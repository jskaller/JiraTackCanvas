import {
  MAX_PAIRINGS,
  buildPairingRecord,
  pairingIdFor,
  pairingIndexKey,
  pairingIndexPrefix,
  pairingKey,
  parentRefOf,
} from './credentialsModel.js';

/**
 * Pairing service (S2), injectable and free of @forge imports so the CAS
 * behaviour is testable under node --test. Production wiring lives in
 * credentials.js.
 *
 * store shape: { get(key), set(key, value, options), remove(key), query(prefix) → values[] }
 */
export function createPairingService(store, { lock = null } = {}) {
  async function getPairing(pairingId) {
    if (typeof pairingId !== 'string' || pairingId.length === 0) return null;
    return (await store.get(pairingKey(pairingId))) || null;
  }

  async function listPairingsForInvite(inviteTokenRef) {
    if (typeof inviteTokenRef !== 'string' || inviteTokenRef.length === 0) return [];
    return (await store.query(pairingIndexPrefix(inviteTokenRef))) || [];
  }

  async function countPairingsForInvite(inviteTokenRef) {
    return (await listPairingsForInvite(inviteTokenRef)).length;
  }

  async function touch(record, now) {
    try {
      await store.set(pairingKey(record.pairingId), { ...record, lastSeenAt: now });
    } catch (e) {
      // lastSeenAt is advisory; never block a session on it.
    }
  }

  /**
   * Resolve-or-create. Idempotent per (invite, installId): the CAS insert is
   * the gate, so two concurrent exchanges cannot both create a pairing.
   * The cap is read from the append-only index, so it counts revoked rows too.
   */
  async function recordPairing({
    inviteToken,
    installId,
    inviteRecord,
    userAgent = null,
    now = Date.now(),
  }) {
    if (typeof inviteToken !== 'string' || inviteToken.length === 0) {
      return { ok: false, code: 'BAD_REQUEST', message: 'Invite token is required.' };
    }
    // A guest invite is always paired to a real device (D113). Making this
    // structural means no caller can reintroduce the shared `installId: ''`
    // pairing by omission.
    if (typeof installId !== 'string' || !/^[a-f0-9]{32}$/.test(installId)) {
      return { ok: false, code: 'BAD_REQUEST', message: 'A device id is required.' };
    }

    const pairingId = pairingIdFor(inviteToken, installId);
    const ref = parentRefOf(inviteToken);

    const work = async () => {
      const existing = await getPairing(pairingId);
      if (existing) {
        await touch(existing, now);
        return { ok: true, pairingId, isNew: false };
      }

      // Counted and inserted under the invite lock, so two devices arriving at
      // the cap boundary cannot both pass the count (RA-7).
      const used = await countPairingsForInvite(ref);
      if (used >= MAX_PAIRINGS) {
        return {
          ok: false,
          code: 'PAIRING_LIMIT',
          message: `This link has reached ${MAX_PAIRINGS} devices. Ask the person who sent it for a new link.`,
        };
      }

      const record = buildPairingRecord({
        inviteToken,
        installId,
        userAgent,
        now,
      });

      try {
        await store.set(pairingKey(pairingId), record, { keyPolicy: 'FAIL_IF_EXISTS' });
      } catch (e) {
        // Only reachable if something outside the lock wrote the same pairing;
        // treat a committed winner as success, otherwise it is a store error.
        const winner = await getPairing(pairingId);
        if (!winner) {
          console.error('[JiraTack] Pairing write failed:', e && e.message ? e.message : e);
          return { ok: false, code: 'INTERNAL', message: 'Could not record this device.' };
        }
        return { ok: true, pairingId, isNew: false };
      }

      // The index is what lists and caps this invite's pairings, so a pairing
      // without one is a device nobody can see or revoke (L-6). If the index
      // write fails, take the pairing back out rather than leave it unindexed.
      try {
        await store.set(
          pairingIndexKey(ref, pairingId),
          { pairingId, installId, firstSeenAt: now },
        );
      } catch (e) {
        console.error('[JiraTack] Pairing index write failed:', e && e.message ? e.message : e);
        try {
          await store.remove(pairingKey(pairingId));
        } catch (e2) {
          console.error('[JiraTack] Pairing rollback failed:', e2 && e2.message ? e2.message : e2);
        }
        return { ok: false, code: 'INTERNAL', message: 'Could not record this device.' };
      }

      return { ok: true, pairingId, isNew: true };
    };

    // Production passes the KVS lock. Without one (unit tests that inject a
    // store) the CAS still guards the pairing and the lock is skipped.
    if (!lock) return work();
    const outcome = await lock(`pairing:${ref}`, work, { ttlSeconds: 10 });
    if (!outcome.locked) {
      return {
        ok: false,
        code: 'RATE_LIMITED',
        message: 'Another device is being paired right now. Try again.',
      };
    }
    return outcome.value;
  }

  return { recordPairing, getPairing, listPairingsForInvite, countPairingsForInvite };
}
