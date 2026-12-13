export const MAX_POINTS = 999_999_999;

export function createPointStore(db) {
  const balance = db.prepare('SELECT points FROM users WHERE id = ?');
  const debit = db.prepare(`UPDATE users SET points = points - @price
    WHERE id = @userId AND points >= @price RETURNING points`);
  const operation = db.prepare('SELECT price, refunded FROM point_redemptions WHERE user_id = ? AND operation_id = ?');

  const redeem = db.transaction((userId, operationId, price) => {
    const previous = operation.get(userId, operationId);
    if (previous) return previous.price === price ? balance.get(userId) : { kind: 'conflict' };
    const result = debit.get({ userId, price });
    if (!result) return { kind: 'insufficient' };
    db.prepare('INSERT INTO point_redemptions(user_id, operation_id, price) VALUES (?, ?, ?)').run(userId, operationId, price);
    return result;
  });

  const refund = db.transaction((userId, operationId) => {
    const previous = operation.get(userId, operationId);
    if (!previous) return { kind: 'missing' };
    if (previous.refunded) return balance.get(userId);
    db.prepare('UPDATE point_redemptions SET refunded = 1 WHERE user_id = ? AND operation_id = ?').run(userId, operationId);
    // The player may have raised the balance manually since redeeming.
    return db.prepare('UPDATE users SET points = MIN(?, points + ?) WHERE id = ? RETURNING points')
      .get(MAX_POINTS, previous.price, userId);
  });

  return {
    set: (userId, points) => db.prepare('UPDATE users SET points = ? WHERE id = ?').run(points, userId),
    balance: userId => balance.get(userId).points,
    debit: (userId, price) => debit.get({ userId, price })?.points,
    redeem: redeem.immediate,
    refund: refund.immediate,
  };
}
