export const MAX_POINTS = 999_999_999;

export function createPointStore(db, readRedeemPrice) {
  const balance = db.prepare('SELECT points FROM users WHERE id = ?');
  const debit = db.prepare(`UPDATE users SET points = points - @price
    WHERE id = @userId AND points >= @price RETURNING points`);
  const operation = db.prepare(`SELECT price, refunded, default_item_id AS defaultItemId, offer_id AS offerId
    FROM point_redemptions LEFT JOIN point_redemption_sources USING (user_id, operation_id)
    WHERE user_id = ? AND operation_id = ?`);
  const saveSource = db.prepare(`INSERT INTO point_redemption_sources(user_id, operation_id, default_item_id, offer_id)
    VALUES (?, ?, ?, ?)`);
  const ledgerInsert = db.prepare(`INSERT INTO point_ledger(user_id, kind, amount, balance, label, reference_id, created_at)
    VALUES (@userId, @kind, @amount, @balance, @label, @referenceId, @createdAt)`);
  const appendLedger = (userId, kind, amount, current, label = '', referenceId = '') => ledgerInsert.run({
    userId, kind, amount, balance: current, label, referenceId, createdAt: new Date().toISOString(),
  });

  const set = db.transaction((userId, value) => {
    const before = balance.get(userId)?.points;
    const result = db.prepare('UPDATE users SET points = ? WHERE id = ?').run(value, userId);
    if (result.changes) appendLedger(userId, 'set', value - before, value);
    return result;
  });

  const debitTransaction = db.transaction((userId, price, { kind = 'collect', label = '', referenceId = '' } = {}) => {
    const result = debit.get({ userId, price });
    if (!result) return undefined;
    appendLedger(userId, kind, -price, result.points, label, referenceId);
    return result.points;
  });

  const collect = db.transaction((userId, price, { free = false, label = '', referenceId = '' } = {}) => {
    if (!free) return debitTransaction(userId, price, { kind: 'collect', label, referenceId });
    const current = balance.get(userId)?.points;
    if (current === undefined) return undefined;
    appendLedger(userId, 'collect', 0, current, label, referenceId);
    return current;
  });

  const redeem = db.transaction((userId, operationId, price, label = '', { defaultItemId = null, offerId = null } = {}) => {
    // An already committed operation must remain retryable after a price change or delisting.
    const previous = operation.get(userId, operationId);
    if (previous) {
      const same = previous.price === price && previous.defaultItemId === defaultItemId && previous.offerId === offerId;
      return same ? balance.get(userId) : { kind: 'conflict' };
    }
    const bound = defaultItemId !== null || offerId !== null;
    if (bound && (price > MAX_POINTS || readRedeemPrice(userId, defaultItemId, offerId) !== price)) {
      return { kind: 'priceMismatch' };
    }
    const result = debit.get({ userId, price });
    if (!result) return { kind: 'insufficient' };
    db.prepare('INSERT INTO point_redemptions(user_id, operation_id, price) VALUES (?, ?, ?)').run(userId, operationId, price);
    if (bound) saveSource.run(userId, operationId, defaultItemId, offerId);
    appendLedger(userId, 'redeem', -price, result.points, label, operationId);
    return result;
  });

  const refund = db.transaction((userId, operationId) => {
    const previous = operation.get(userId, operationId);
    if (!previous) return { kind: 'missing' };
    if (previous.refunded) return balance.get(userId);
    const before = balance.get(userId)?.points;
    const label = redeemLabel.get(userId, operationId) || '';
    db.prepare('UPDATE point_redemptions SET refunded = 1 WHERE user_id = ? AND operation_id = ?').run(userId, operationId);
    // The player may have raised the balance manually since redeeming.
    const result = db.prepare('UPDATE users SET points = MIN(?, points + ?) WHERE id = ? RETURNING points')
      .get(MAX_POINTS, previous.price, userId);
    appendLedger(userId, 'refund', result.points - before, result.points, label, operationId);
    return result;
  });

  const redeemLabel = db.prepare("SELECT label FROM point_ledger WHERE user_id = ? AND kind = 'redeem' AND reference_id = ?").pluck();
  const claim = db.prepare('SELECT 1 FROM quest_claims WHERE user_id = ? AND quest_id = ?');
  const addReward = db.prepare(`UPDATE users SET points = points + @reward
    WHERE id = @userId AND points <= @maximum RETURNING points`);
  const questInsert = db.prepare(`INSERT INTO quest_claims(user_id, quest_id, reward, title, created_at)
    VALUES (@userId, @questId, @reward, @title, @createdAt)`);
  const claimQuest = db.transaction((userId, questId, reward, title) => {
    if (claim.get(userId, questId)) return { points: balance.get(userId).points, alreadyClaimed: true };
    const result = addReward.get({ userId, reward, maximum: MAX_POINTS - reward });
    if (!result) return { kind: 'overflow' };
    const createdAt = new Date().toISOString();
    questInsert.run({ userId, questId, reward, title, createdAt });
    appendLedger(userId, 'quest', reward, result.points, title, questId);
    return { points: result.points, alreadyClaimed: false };
  });

  const pageLedger = db.transaction((userId, offset = 0, limit = 50) => {
    const { total } = db.prepare('SELECT COUNT(*) AS total FROM point_ledger WHERE user_id = ?').get(userId);
    const items = db.prepare(`SELECT id, kind, amount, balance, label, created_at AS createdAt FROM point_ledger
      WHERE user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?`).all(userId, limit, offset);
    return { items, total, offset, limit };
  });

  return {
    set: set.immediate,
    balance: userId => balance.get(userId).points,
    debit: (userId, price, options) => debitTransaction.immediate(userId, price, options),
    collect: collect.immediate,
    redeem: redeem.immediate,
    refund: refund.immediate,
    claimQuest: claimQuest.immediate,
    pageLedger: pageLedger.deferred,
  };
}
