#!/usr/bin/env node
/**
 * Street War: Battle Cars — Leaderboard Deduplication & 30-Day Inactive Guest Cleanup
 *
 * Usage:
 *   node server/cleanup-accounts.js --dry-run   (default: logs what would be deleted)
 *   node server/cleanup-accounts.js --live      (executes deletions in Firestore)
 *
 * Safety:
 *   - Strictly NEVER deletes Google/Gmail-linked or non-guest accounts.
 *   - Deduplicates leaderboard records sharing the same canonical Firebase `uid`,
 *     keeping the highest score / most recent `updatedAt`.
 */

const GUEST_INACTIVE_MS = 30 * 24 * 60 * 60 * 1000;
const isLive = process.argv.includes('--live');
const dryRun = !isLive;

function isGuestRecord(rec) {
    if (!rec || typeof rec !== 'object') return false;
    if (rec.isGuest === true) return true;
    const prov = String(rec.authProvider || '').toLowerCase();
    if (prov === 'guest' || prov === 'anonymous') return true;
    if (rec.isAnonymous === true) return true;
    if (rec.email && String(rec.email).includes('@')) return false;
    if (prov === 'google' || prov === 'google.com' || prov === 'password' || prov === 'email') return false;
    return false;
}

function scoreEntry(d) {
    return (Number(d.kills) || 0) * 1000 + (Number(d.wins) || 0) * 500 + (Number(d.damage) || 0);
}

async function main() {
    let admin;
    try {
        admin = require('firebase-admin');
    } catch (e) {
        console.log(JSON.stringify({
            ok: false,
            dryRun,
            reason: 'firebase-admin not installed in this environment. Run inside server/ after npm install.'
        }, null, 2));
        return;
    }

    if (!admin.apps.length) {
        if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
            admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)) });
        } else {
            console.log(JSON.stringify({
                ok: false,
                dryRun,
                reason: 'Set FIREBASE_SERVICE_ACCOUNT_JSON (or GOOGLE_APPLICATION_CREDENTIALS) to run Firestore cleanup.'
            }, null, 2));
            return;
        }
    }

    const db = admin.firestore();
    const now = Date.now();
    const report = {
        dryRun,
        timestamp: new Date(now).toISOString(),
        leaderboardTotal: 0,
        leaderboardDuplicates: 0,
        leaderboardOrphans: 0,
        inactiveGuestUsers: 0,
        inactiveGuestProfiles: 0,
        skippedNonGuestUsers: 0,
        deletedDocs: 0
    };

    const toDelete = [];

    // 1. Leaderboard deduplication & expired guest purge
    const lbSnap = await db.collection('leaderboard').get();
    report.leaderboardTotal = lbSnap.size;
    const byUid = new Map();
    lbSnap.forEach(doc => {
        const d = doc.data() || {};
        const uid = String(d.uid || doc.id || '').trim();
        if (!uid) {
            report.leaderboardOrphans++;
            toDelete.push(doc.ref);
            return;
        }
        const lastAct = Number(d.lastActiveAt || d.clientUpdatedAt || d.updatedAt || 0);
        if (isGuestRecord(d) && lastAct > 0 && (now - lastAct > GUEST_INACTIVE_MS)) {
            report.inactiveGuestUsers++;
            toDelete.push(doc.ref);
            return;
        }
        const prev = byUid.get(uid);
        const s = scoreEntry(d);
        if (!prev) {
            byUid.set(uid, { doc, score: s, updatedAt: lastAct });
        } else {
            report.leaderboardDuplicates++;
            if (s > prev.score || (s === prev.score && lastAct > prev.updatedAt)) {
                toDelete.push(prev.doc.ref);
                byUid.set(uid, { doc, score: s, updatedAt: lastAct });
            } else {
                toDelete.push(doc.ref);
            }
        }
    });

    // 2. Inactive (>30d) unlinked Guest accounts
    const usersSnap = await db.collection('users').get();
    const expiredUids = new Set();
    usersSnap.forEach(doc => {
        const d = doc.data() || {};
        if (!isGuestRecord(d)) {
            report.skippedNonGuestUsers++;
            return;
        }
        const lastAct = Number(d.lastActiveAt || d.lastLoginAt || d.clientUpdatedAt || 0);
        if (lastAct > 0 && (now - lastAct > GUEST_INACTIVE_MS)) {
            expiredUids.add(doc.id);
            toDelete.push(doc.ref);
        }
    });

    if (expiredUids.size > 0) {
        const profSnap = await db.collection('playerProfiles').get();
        profSnap.forEach(doc => {
            const d = doc.data() || {};
            if (d.uid && expiredUids.has(d.uid) && isGuestRecord(d)) {
                report.inactiveGuestProfiles++;
                toDelete.push(doc.ref);
            }
        });
    }

    if (!dryRun && toDelete.length > 0) {
        for (let i = 0; i < toDelete.length; i += 400) {
            const batch = db.batch();
            toDelete.slice(i, i + 400).forEach(ref => batch.delete(ref));
            await batch.commit();
            report.deletedDocs += Math.min(400, toDelete.length - i);
        }
    }

    console.log(JSON.stringify({ ok: true, report }, null, 2));
}

main().catch(err => {
    console.error('Cleanup error:', err);
    process.exit(1);
});
