const test = require('node:test');
const assert = require('node:assert/strict');
const { quoteCoins, splitCoins, DEFAULT_COIN_SETTINGS, bookingPayableAmount } = require('../dist/src/services/coins.service');

test('1000 rupee bill with 5000 coins uses only 100 coins', () => {
  const quote = quoteCoins({
    subtotal: '1000.00',
    availableCoins: 5000,
    redeem: true,
    settings: DEFAULT_COIN_SETTINGS,
  });
  assert.equal(quote.coinsToUse, 100);
  assert.equal(quote.discountAmount, '100.00');
  assert.equal(quote.payableAmount, '900.00');
  assert.equal(quote.coinsPerRupee, 1);
});

test('low balance uses only available coins', () => {
  const quote = quoteCoins({
    subtotal: '1000.00',
    availableCoins: 40,
    redeem: true,
    settings: DEFAULT_COIN_SETTINGS,
  });
  assert.equal(quote.coinsToUse, 40);
  assert.equal(quote.payableAmount, '960.00');
});

test('redemption off leaves the full bill', () => {
  const quote = quoteCoins({
    subtotal: '1000.00',
    availableCoins: 5000,
    redeem: false,
    settings: DEFAULT_COIN_SETTINGS,
  });
  assert.equal(quote.coinsToUse, 0);
  assert.equal(quote.payableAmount, '1000.00');
});

test('cart coin split stays within the reserved total', () => {
  const shares = splitCoins(100, ['600.00', '400.00']);
  assert.equal(shares.reduce((sum, coins) => sum + coins, 0), 100);
  assert.equal(shares[0], 60);
  assert.equal(shares[1], 40);
});

test('payable amount subtracts coin discount', () => {
  assert.equal(bookingPayableAmount({ totalAmount: '1000.00', coinDiscountAmount: '100.00' }), '900.00');
});

test('1 coin equals 1 rupee', () => {
  const quote = quoteCoins({
    subtotal: '1000.00',
    availableCoins: 5000,
    redeem: true,
    settings: DEFAULT_COIN_SETTINGS,
  });
  assert.equal(quote.coinsPerRupee, 1);
  assert.equal(quote.discountAmount, String(quote.coinsToUse) + '.00');
});

test('499 rupee bill with 5000 coins redeems 49 and leaves 450 payable', () => {
  const quote = quoteCoins({
    subtotal: '499.00',
    availableCoins: 5000,
    redeem: true,
    settings: DEFAULT_COIN_SETTINGS,
  });
  assert.equal(quote.maxCoins, 49);
  assert.equal(quote.coinsToUse, 49);
  assert.equal(quote.payableAmount, '450.00');
  assert.equal(quote.availableCoins - quote.coinsToUse, 4951);
});

test('zero coins leave the full bill', () => {
  const quote = quoteCoins({
    subtotal: '499.00',
    availableCoins: 0,
    redeem: true,
    settings: DEFAULT_COIN_SETTINGS,
  });
  assert.equal(quote.maxCoins, 0);
  assert.equal(quote.coinsToUse, 0);
  assert.equal(quote.payableAmount, '499.00');
});

test('10 percent cap rounds down to a whole coin', () => {
  const quote = quoteCoins({
    subtotal: '999.00',
    availableCoins: 5000,
    redeem: true,
    settings: DEFAULT_COIN_SETTINGS,
  });
  assert.equal(quote.coinsToUse, 99);
  assert.equal(quote.payableAmount, '900.00');
});

test('bill below the minimum coin use leaves the full amount', () => {
  const quote = quoteCoins({
    subtotal: '9.00',
    availableCoins: 5000,
    redeem: true,
    settings: DEFAULT_COIN_SETTINGS,
  });
  assert.equal(quote.coinsToUse, 0);
  assert.equal(quote.payableAmount, '9.00');
});

test('missing coin discount keeps the original payable amount', () => {
  assert.equal(bookingPayableAmount({ totalAmount: '1000.00' }), '1000.00');
});

test('welcome bonus defaults to 500 coins and other rewards stay off', () => {
  assert.equal(DEFAULT_COIN_SETTINGS.welcomeBonusEnabled, true);
  assert.equal(DEFAULT_COIN_SETTINGS.welcomeBonusCoins, 500);
  assert.equal(DEFAULT_COIN_SETTINGS.maxRedemptionPercent, 10);
  assert.equal(DEFAULT_COIN_SETTINGS.purchaseRewardEnabled, false);
  assert.equal(DEFAULT_COIN_SETTINGS.referralRewardEnabled, false);
  assert.equal(DEFAULT_COIN_SETTINGS.birthdayRewardEnabled, false);
  assert.equal(DEFAULT_COIN_SETTINGS.campaignRewardEnabled, false);
  assert.equal(DEFAULT_COIN_SETTINGS.expiryEnabled, false);
});
