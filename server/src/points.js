export const MAX_POINTS = 999_999_999;

export function createPointStore(db, readRedeemSource) {
  const balance = db.prepare('SELECT points FROM users WHERE id = ?');
  const debit = db.prepare(`UPDATE users SET points = points - @price
    WHERE id = @userId AND points >= @price RETURNING points`);
  const addReward = db.prepare(`UPDATE users SET points = points + @reward
    WHERE id = @userId AND points <= @maximum RETURNING points`);
  const operation = db.prepare(`SELECT price, refunded, default_item_id AS defaultItemId, offer_id AS offerId,
      author_id AS payoutAuthorId, label AS payoutLabel, confirmed, commission_percent AS commissionPercent,
      repeat_redemption AS repeatRedemption
    FROM point_redemptions LEFT JOIN point_redemption_sources USING (user_id, operation_id)
    LEFT JOIN point_redemption_payouts USING (user_id, operation_id)
    WHERE user_id = ? AND operation_id = ?`);
  const saveSource = db.prepare(`INSERT INTO point_redemption_sources(user_id, operation_id, default_item_id, offer_id)
    VALUES (?, ?, ?, ?)`);
  const savePayout = db.prepare(`INSERT INTO point_redemption_payouts
    (user_id, operation_id, author_id, label, commission_percent, repeat_redemption) VALUES (?, ?, ?, ?, ?, ?)`);
  const confirmedOffer = db.prepare(`SELECT 1 FROM point_redemption_sources s
    JOIN point_redemption_payouts p USING (user_id, operation_id)
    WHERE s.user_id = ? AND s.offer_id = ? AND p.confirmed = 1 LIMIT 1`);
  const markConfirmed = db.prepare('UPDATE point_redemption_payouts SET confirmed = 1 WHERE user_id = ? AND operation_id = ?');
  const voidPayout = db.prepare('DELETE FROM point_redemption_payouts WHERE user_id = ? AND operation_id = ? AND confirmed = 0');
  const selectCommission = db.prepare(`SELECT collection_percent AS collectionPercent,
    first_redemption_percent AS firstRedemptionPercent, repeat_redemption_percent AS repeatRedemptionPercent
    FROM workshop_commission_settings WHERE id = 1`);
  const upsertCommission = db.prepare(`INSERT INTO workshop_commission_settings VALUES
    (1, @collectionPercent, @firstRedemptionPercent, @repeatRedemptionPercent) ON CONFLICT(id) DO UPDATE SET
    collection_percent = excluded.collection_percent, first_redemption_percent = excluded.first_redemption_percent,
    repeat_redemption_percent = excluded.repeat_redemption_percent`);
  const commissionSettings = () => selectCommission.get() ?? { collectionPercent: 0, firstRedemptionPercent: 0, repeatRedemptionPercent: 0 };
  const commissionTotal = db.prepare('SELECT COALESCE(SUM(amount), 0) FROM workshop_commission_ledger').pluck();
  const recentCommissions = db.prepare(`SELECT kind, label, gross, percent, amount, created_at AS createdAt
    FROM workshop_commission_ledger ORDER BY id DESC LIMIT 20`);
  const readWorkshopCommission = db.transaction(() => ({
    ...commissionSettings(), total: commissionTotal.get(), recent: recentCommissions.all(),
  }));
  const setWorkshopCommission = db.transaction(settings => {
    upsertCommission.run(settings);
    return readWorkshopCommission();
  });
  const recordCommission = db.prepare(`INSERT INTO workshop_commission_ledger
    (kind, buyer_id, author_id, reference_id, label, gross, percent, amount, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const ledgerInsert = db.prepare(`INSERT INTO point_ledger(user_id, kind, amount, balance, label, reference_id, created_at)
    VALUES (@userId, @kind, @amount, @balance, @label, @referenceId, @createdAt)`);
  const appendLedger = (userId, kind, amount, current, label = '', referenceId = '') => ledgerInsert.run({
    userId, kind, amount, balance: current, label, referenceId, createdAt: new Date().toISOString(),
  });
  const eligibleAuthor = (buyerId, authorId) => authorId && authorId !== buyerId ? balance.get(authorId) : undefined;
  const commissionAmount = (gross, percent) => Math.floor(gross * percent / 100);
  const postSale = (authorId, gross, label, reference, percent, repeat = false) => {
    const fee = commissionAmount(gross, percent);
    const net = gross - fee;
    const result = addReward.get({ userId: authorId, reward: net, maximum: MAX_POINTS - net });
    if (!result) return false;
    appendLedger(authorId, 'workshop_sale', net, result.points, label, JSON.stringify(reference));
    if (fee) {
      const [kind, buyerId, referenceId] = reference;
      recordCommission.run(repeat ? 'repeat_redeem' : kind, buyerId, authorId, referenceId, label, gross, percent, fee, new Date().toISOString());
    }
    return true;
  };

  const set = db.transaction((userId, value) => {
    const before = balance.get(userId)?.points;
    const result = db.prepare('UPDATE users SET points = ? WHERE id = ?').run(value, userId);
    if (result.changes) appendLedger(userId, 'set', value - before, value);
    return result;
  });

  const collect = db.transaction((userId, price, { free = false, authorId, label = '', referenceId = '' } = {}) => {
    const current = balance.get(userId);
    if (!current || (!free && current.points < price)) return { kind: 'insufficient' };
    const author = !free && price > 0 ? eligibleAuthor(userId, authorId) : undefined;
    const percent = author ? commissionSettings().collectionPercent : 0;
    if (author && author.points > MAX_POINTS - (price - commissionAmount(price, percent))) return { kind: 'payoutUnavailable' };
    const result = free ? current : debit.get({ userId, price });
    appendLedger(userId, 'collect', free ? 0 : -price, result.points, label, referenceId);
    if (author && !postSale(authorId, price, label, ['collect', userId, referenceId], percent)) {
      throw new Error('Workshop collection payout changed during transaction');
    }
    return result;
  });

  const redeem = db.transaction((userId, operationId, price, label = '', {
    defaultItemId = null, offerId = null, confirmDelivery = false,
  } = {}) => {
    // An already committed operation must remain retryable after a price change or delisting.
    const previous = operation.get(userId, operationId);
    if (previous) {
      const same = previous.price === price && previous.defaultItemId === defaultItemId && previous.offerId === offerId;
      if (!same) return { kind: 'conflict' };
      const result = balance.get(userId);
      if (!previous.refunded && previous.payoutAuthorId && !previous.confirmed) result.deliveryPending = true;
      return result;
    }
    const bound = defaultItemId !== null || offerId !== null;
    const source = bound ? readRedeemSource(userId, defaultItemId, offerId) : undefined;
    if (bound && (price > MAX_POINTS || source?.price !== price)) {
      return { kind: 'priceMismatch' };
    }
    const result = debit.get({ userId, price });
    if (!result) return { kind: 'insufficient' };
    db.prepare('INSERT INTO point_redemptions(user_id, operation_id, price) VALUES (?, ?, ?)').run(userId, operationId, price);
    if (bound) saveSource.run(userId, operationId, defaultItemId, offerId);
    appendLedger(userId, 'redeem', -price, result.points, label, operationId);
    if (confirmDelivery === true && offerId !== null && price > 0 && eligibleAuthor(userId, source?.authorId)) {
      const repeat = confirmedOffer.get(userId, offerId) ? 1 : 0;
      const settings = commissionSettings();
      // Pin the author's cut when the buyer pays, not when the delivery callback arrives.
      const percent = repeat ? settings.repeatRedemptionPercent : settings.firstRedemptionPercent;
      savePayout.run(userId, operationId, source.authorId, source.label, percent, repeat);
      result.deliveryPending = true;
    }
    return result;
  });

  const refund = db.transaction((userId, operationId) => {
    const previous = operation.get(userId, operationId);
    if (!previous) return { kind: 'missing' };
    if (previous.confirmed) return { kind: 'confirmed' };
    if (previous.refunded) return balance.get(userId);
    const before = balance.get(userId)?.points;
    const label = redeemLabel.get(userId, operationId) || '';
    db.prepare('UPDATE point_redemptions SET refunded = 1 WHERE user_id = ? AND operation_id = ?').run(userId, operationId);
    if (previous.payoutAuthorId) voidPayout.run(userId, operationId);
    // The player may have raised the balance manually since redeeming.
    const result = db.prepare('UPDATE users SET points = MIN(?, points + ?) WHERE id = ? RETURNING points')
      .get(MAX_POINTS, previous.price, userId);
    appendLedger(userId, 'refund', result.points - before, result.points, label, operationId);
    return result;
  });

  const confirm = db.transaction((userId, operationId) => {
    const previous = operation.get(userId, operationId);
    if (!previous) return { kind: 'missing' };
    if (previous.refunded) return { kind: 'refunded' };
    // No-payout operations retain their original refundability.
    if (!previous.payoutAuthorId || previous.confirmed) return balance.get(userId);
    if (!postSale(previous.payoutAuthorId, previous.price, previous.payoutLabel, ['redeem', userId, operationId],
      previous.commissionPercent, previous.repeatRedemption === 1)) {
      return { kind: 'payoutUnavailable' };
    }
    markConfirmed.run(userId, operationId);
    return balance.get(userId);
  });

  const redeemLabel = db.prepare("SELECT label FROM point_ledger WHERE user_id = ? AND kind = 'redeem' AND reference_id = ?").pluck();
  const claim = db.prepare('SELECT reward, title, rank, completion, reward_pending FROM quest_claims WHERE user_id = ? AND quest_id = ?');
  const questInsert = db.prepare(`INSERT INTO quest_claims(user_id, quest_id, reward, title, created_at, rank, completion, reward_pending)
    VALUES (@userId, @questId, @reward, @title, @createdAt, @rank, @completion, @pending)`);
  const questPaid = db.prepare('UPDATE quest_claims SET reward_pending = 0 WHERE user_id = ? AND quest_id = ?');
  const claimQuest = db.transaction((userId, questId, reward, title, rank = '', completion = '') => {
    const previous = claim.get(userId, questId);
    // Replays always describe the original decision, even after a local table rollback.
    const report = Boolean(completion);
    if (previous) ({ reward, title, rank, completion } = previous);
    const receipt = report ? { quest: { completion, rank, reward } } : {};
    if (previous && !previous.reward_pending) return { points: balance.get(userId).points, alreadyClaimed: true, ...receipt };
    const result = addReward.get({ userId, reward, maximum: MAX_POINTS - reward });
    // A full wallet must not invalidate a system completion. Only the initial
    // INSERT fires the achievement trigger; later payouts UPDATE the same row.
    if (!result && completion !== 'system') return { kind: 'overflow' };
    if (!previous) questInsert.run({ userId, questId, reward, title, createdAt: new Date().toISOString(), rank, completion, pending: result ? 0 : 1 });
    if (!result) return { kind: 'overflow', rewardPending: true, ...receipt };
    if (previous) questPaid.run(userId, questId);
    appendLedger(userId, 'quest', reward, result.points, title, questId);
    return { points: result.points, alreadyClaimed: false, ...receipt };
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
    collect: collect.immediate,
    readWorkshopCommission: readWorkshopCommission.deferred,
    setWorkshopCommission: setWorkshopCommission.immediate,
    redeem: redeem.immediate,
    confirm: confirm.immediate,
    refund: refund.immediate,
    claimQuest: claimQuest.immediate,
    pageLedger: pageLedger.deferred,
  };
}
