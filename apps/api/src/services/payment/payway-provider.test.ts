import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import {
  PAYWAY_SIGNATURE_HEADER,
  PayWayPaymentProvider,
  formatPayWayAmount,
  generateCallbackHash,
  isPayWaySuccessCode,
  parsePayWayTimestamp,
  phpValueToString,
  toMinorUnits,
  validatePayWayCallbackUrl
} from './payway-provider.js';
import type { CreatePaymentParams } from './provider.js';

const API_KEY = 'test_payway_api_key';
const MERCHANT_ID = 'ec000001';
const SECRET = 'whsec_test_value';

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
}

function stubFetch(responseBody: unknown): { calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { body?: string }) => {
      calls.push({ url: String(url), body: JSON.parse(init?.body ?? '{}') as Record<string, unknown> });
      return jsonResponse(responseBody);
    })
  );
  return { calls };
}

function createParams(overrides: Partial<CreatePaymentParams> = {}): CreatePaymentParams {
  return {
    orderId: 'order-1',
    amount: '2.60',
    currency: 'usd',
    reference: 'REF123456789',
    idempotencyKey: 'idem-1',
    expiresAt: new Date(Date.now() + 15 * 60_000),
    ...overrides
  };
}

function field(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  return value === undefined || value === null ? '' : String(value);
}

function expectedGenerateQrHash(body: Record<string, unknown>): string {
  const concatenated = [
    'req_time',
    'merchant_id',
    'tran_id',
    'amount',
    'items',
    'first_name',
    'last_name',
    'email',
    'phone',
    'purchase_type',
    'payment_option',
    'callback_url',
    'return_deeplink',
    'currency',
    'custom_fields',
    'return_params',
    'payout',
    'lifetime',
    'qr_image_template'
  ]
    .map((key) => field(body, key))
    .join('');
  return crypto.createHmac('sha512', API_KEY).update(concatenated).digest('base64');
}

const GENERATE_QR_SUCCESS = {
  status: { code: '0', message: 'Success!', tran_id: 'TRAN-FROM-PAYWAY' },
  qrString: '00020101021230...',
  qrImage: 'data:image/png;base64,AAAA',
  abapay_deeplink: 'abamobilebank://ababank.com?type=payway',
  checkout_qr_url: 'https://checkout-sandbox.payway.com.kh/qr/abc'
};

function checkResponse(data: Record<string, unknown>, code: string | number = '00') {
  return { status: { code, message: 'Success' }, data };
}

describe('PayWayPaymentProvider', () => {
  beforeEach(() => {
    vi.stubEnv('ABA_PAYWAY_ENVIRONMENT', 'sandbox');
    vi.stubEnv('ABA_PAYWAY_MERCHANT_ID', MERCHANT_ID);
    vi.stubEnv('ABA_PAYWAY_API_KEY', API_KEY);
    vi.stubEnv('ABA_PAYWAY_API_URL', '');
    // Default to a valid public callback so tests that are not about callback
    // configuration can create a payment. Tests targeting the callback path
    // override or clear this themselves.
    vi.stubEnv('ABA_PAYWAY_CALLBACK_URL', 'https://api.example.com/api/payments/webhook/payway');
    vi.stubEnv('API_URL', '');
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('createPayment', () => {
    it('sends a generate-qr hash computed in the documented field order', async () => {
      vi.stubEnv('ABA_PAYWAY_CALLBACK_URL', 'https://api.example.com/api/payments/webhook/payway');
      const { calls } = stubFetch(GENERATE_QR_SUCCESS);
      const provider = new PayWayPaymentProvider();

      await provider.createPayment(
        createParams({ metadata: { firstName: 'Jim', lastName: 'Rotha', email: 'jim@example.com', phone: '012345678' } })
      );

      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe('https://checkout-sandbox.payway.com.kh/api/payment-gateway/v1/payments/generate-qr');
      const body = calls[0].body;
      expect(body.hash).toBe(expectedGenerateQrHash(body));
    });

    it('derives lifetime from expiresAt and uses the same value in hash and body', async () => {
      const { calls } = stubFetch(GENERATE_QR_SUCCESS);
      const provider = new PayWayPaymentProvider();

      await provider.createPayment(createParams({ expiresAt: new Date(Date.now() + 15 * 60_000) }));

      const body = calls[0].body;
      expect(body.lifetime).toBe(15);
      expect(body.hash).toBe(expectedGenerateQrHash(body));

      const withTenAsLifetime = crypto
        .createHmac('sha512', API_KEY)
        .update(
          [
            body.req_time, body.merchant_id, body.tran_id, body.amount, '', '', '', '', '',
            body.purchase_type, body.payment_option, '', '', body.currency, '', body.return_params, '', '10',
            body.qr_image_template
          ].join('')
        )
        .digest('base64');
      expect(body.hash).not.toBe(withTenAsLifetime);
    });

    it('sends the normalized amount in the body and signs those same bytes', async () => {
      const { calls } = stubFetch(GENERATE_QR_SUCCESS);
      const provider = new PayWayPaymentProvider();

      // "5.00" is what the deposit path produces via toFixed(2).
      await provider.createPayment(createParams({ amount: '5.00' }));

      const body = calls[0].body;
      expect(body.amount).toBe('5');
      expect(body.amount).toBe(formatPayWayAmount('5.00'));
      // The hash must be computed over the normalized value, not the raw input.
      expect(body.hash).toBe(expectedGenerateQrHash(body));
    });

    it('signs the order and deposit serializations of the same amount identically', async () => {
      const { calls } = stubFetch(GENERATE_QR_SUCCESS, GENERATE_QR_SUCCESS);
      const provider = new PayWayPaymentProvider();

      // Order path uses Decimal#toString() ("2.6"); deposit path uses toFixed(2) ("2.60").
      await provider.createPayment(createParams({ amount: '2.6' }));
      await provider.createPayment(createParams({ amount: '2.60' }));

      expect(calls[0].body.amount).toBe('2.6');
      expect(calls[1].body.amount).toBe('2.6');
      expect(calls[0].body.amount).toBe(calls[1].body.amount);
      expect(calls[0].body.hash).toBe(expectedGenerateQrHash(calls[0].body));
      expect(calls[1].body.hash).toBe(expectedGenerateQrHash(calls[1].body));
    });

    it('refuses an amount PayWay cannot represent instead of rounding it', async () => {
      const { calls } = stubFetch(GENERATE_QR_SUCCESS);
      const provider = new PayWayPaymentProvider();

      const result = await provider.createPayment(createParams({ amount: '2.605' }));

      expect(result.success).toBe(false);
      expect(calls).toHaveLength(0);
    });

    it('clamps lifetime to PayWay limits and defaults to 15 when expiresAt is missing', async () => {
      const { calls } = stubFetch(GENERATE_QR_SUCCESS);
      const provider = new PayWayPaymentProvider();

      await provider.createPayment(createParams({ expiresAt: new Date(Date.now() + 30_000) }));
      await provider.createPayment(createParams({ expiresAt: new Date(Date.now() + 24 * 60 * 60_000) }));
      await provider.createPayment(createParams({ expiresAt: undefined as unknown as Date }));

      expect(calls.map((call) => call.body.lifetime)).toEqual([3, 120, 15]);
      for (const call of calls) {
        expect(call.body.hash).toBe(expectedGenerateQrHash(call.body));
      }
    });

    it('returns the native QR data and no paymentUrl on success', async () => {
      stubFetch(GENERATE_QR_SUCCESS);
      const provider = new PayWayPaymentProvider();

      const result = await provider.createPayment(createParams());

      expect(result.success).toBe(true);
      expect(result.qrCodeData).toBe(GENERATE_QR_SUCCESS.qrString);
      expect(result.qrCodeImage).toBe(GENERATE_QR_SUCCESS.qrImage);
      expect(result.paymentUrl).toBeUndefined();
      // The locally generated tran_id is authoritative for lookup and idempotency;
      // a different id echoed by the provider is not adopted.
      expect(result.providerPaymentId).toHaveLength(18);
      expect(result.providerPaymentId).not.toBe('TRAN-FROM-PAYWAY');
      expect(result.metadata).toMatchObject({
        tranId: result.providerPaymentId,
        abapayDeeplink: GENERATE_QR_SUCCESS.abapay_deeplink,
        checkoutQrUrl: GENERATE_QR_SUCCESS.checkout_qr_url,
        environment: 'sandbox'
      });
    });

    it('refuses to create a QR when ABA_PAYWAY_CALLBACK_URL is unset', async () => {
      vi.stubEnv('ABA_PAYWAY_CALLBACK_URL', '');
      const { calls } = stubFetch(GENERATE_QR_SUCCESS);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const provider = new PayWayPaymentProvider();

      const result = await provider.createPayment(createParams());

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/ABA_PAYWAY_CALLBACK_URL is not set/);
      expect(calls).toHaveLength(0);
    });

    it('never falls back to API_URL, even when it looks public', async () => {
      // API_URL is an internal Service URL in Docker (`http://api:4000`); using it
      // would both leak internal topology and break settlement.
      vi.stubEnv('ABA_PAYWAY_CALLBACK_URL', '');
      vi.stubEnv('API_URL', 'https://api.example.com');
      const { calls } = stubFetch(GENERATE_QR_SUCCESS);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const provider = new PayWayPaymentProvider();

      const result = await provider.createPayment(createParams());

      expect(result.success).toBe(false);
      expect(calls).toHaveLength(0);
    });

    it('never sends an internal Docker hostname to ABA', async () => {
      vi.stubEnv('API_URL', 'http://api:4000');
      vi.stubEnv('ABA_PAYWAY_CALLBACK_URL', 'http://api:4000/api/payments/webhook/payway');
      const { calls } = stubFetch(GENERATE_QR_SUCCESS);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const provider = new PayWayPaymentProvider();

      const result = await provider.createPayment(createParams());

      expect(result.success).toBe(false);
      expect(calls).toHaveLength(0);
      expect(JSON.stringify(calls)).not.toContain('api:4000');
    });

    it('sends and hashes the encoded value for a valid public HTTPS callback', async () => {
      const { calls } = stubFetch(GENERATE_QR_SUCCESS);
      const provider = new PayWayPaymentProvider();

      await provider.createPayment(createParams());

      const expected = Buffer.from('https://api.example.com/api/payments/webhook/payway').toString('base64');
      expect(calls[0].body.callback_url).toBe(expected);
      expect(calls[0].body.hash).toBe(expectedGenerateQrHash(calls[0].body));
    });
  });

  describe('validatePayWayCallbackUrl', () => {
    const VALID = 'https://api.jrdigitallicense.win/api/payments/webhook/payway';

    it('accepts a public HTTPS URL on the callback route', () => {
      expect(validatePayWayCallbackUrl(VALID)).toEqual({ ok: true, url: VALID });
    });

    it('accepts a trailing slash and normalizes it away', () => {
      const withSlash = `${VALID}/`;
      expect(validatePayWayCallbackUrl(withSlash)).toEqual({ ok: true, url: VALID });
    });

    it('rejects a missing or blank URL', () => {
      expect(validatePayWayCallbackUrl(undefined).ok).toBe(false);
      expect(validatePayWayCallbackUrl('').ok).toBe(false);
      expect(validatePayWayCallbackUrl('   ').ok).toBe(false);
    });

    it('rejects any non-HTTPS scheme, including plain HTTP', () => {
      const http = validatePayWayCallbackUrl('http://api.example.com/api/payments/webhook/payway');
      expect(http.ok).toBe(false);
      expect(http.ok === false && http.reason).toMatch(/must use https/);
    });

    it('rejects internal Docker service hostnames', () => {
      for (const candidate of [
        'http://api:4000/api/payments/webhook/payway',
        'https://api/api/payments/webhook/payway',
        'https://postgres/api/payments/webhook/payway',
        'https://redis/api/payments/webhook/payway',
        'https://localhost/api/payments/webhook/payway'
      ]) {
        expect(validatePayWayCallbackUrl(candidate).ok).toBe(false);
      }
    });

    it('rejects private and loopback IP addresses', () => {
      for (const candidate of [
        'https://127.0.0.1/api/payments/webhook/payway',
        'https://10.0.0.5/api/payments/webhook/payway',
        'https://192.168.1.10/api/payments/webhook/payway',
        'https://172.16.4.2/api/payments/webhook/payway',
        'https://169.254.1.1/api/payments/webhook/payway'
      ]) {
        expect(validatePayWayCallbackUrl(candidate).ok).toBe(false);
      }
    });

    it('rejects non-public and single-label domains', () => {
      for (const candidate of [
        'https://server.local/api/payments/webhook/payway',
        'https://api.internal/api/payments/webhook/payway',
        'https://host.docker/api/payments/webhook/payway'
      ]) {
        expect(validatePayWayCallbackUrl(candidate).ok).toBe(false);
      }
    });

    it('rejects a public HTTPS URL on the wrong route', () => {
      const wrongPath = validatePayWayCallbackUrl('https://api.example.com/api/payments/webhook/khqrcc');
      expect(wrongPath.ok).toBe(false);
      expect(wrongPath.ok === false && wrongPath.reason).toMatch(/must target/);
    });

    it('rejects a URL carrying a query string or fragment', () => {
      expect(validatePayWayCallbackUrl(`${VALID}?x=1`).ok).toBe(false);
      expect(validatePayWayCallbackUrl(`${VALID}#frag`).ok).toBe(false);
    });

    it('rejects a relative or malformed value', () => {
      expect(validatePayWayCallbackUrl('/api/payments/webhook/payway').ok).toBe(false);
      expect(validatePayWayCallbackUrl('not a url').ok).toBe(false);
    });
  });

  describe('verifyPayment / getPaymentStatus', () => {
    it('sends a check-transaction-2 hash over req_time, merchant_id and tran_id', async () => {
      const { calls } = stubFetch(checkResponse({ payment_status_code: 2, payment_status: 'PENDING' }));
      const provider = new PayWayPaymentProvider();

      await provider.verifyPayment({ providerPaymentId: 'TRAN1' });

      expect(calls[0].url).toBe('https://checkout-sandbox.payway.com.kh/api/payment-gateway/v1/payments/check-transaction-2');
      const body = calls[0].body;
      const expected = crypto
        .createHmac('sha512', API_KEY)
        .update(`${field(body, 'req_time')}${MERCHANT_ID}TRAN1`)
        .digest('base64');
      expect(body.hash).toBe(expected);
    });

    it('returns SUCCEEDED for payment_status_code 0', async () => {
      stubFetch(
        checkResponse({
          payment_status_code: 0,
          payment_status: 'APPROVED',
          payment_amount: 2.6,
          payment_currency: 'USD',
          apv: '123456'
        })
      );
      const provider = new PayWayPaymentProvider();

      const result = await provider.verifyPayment({ providerPaymentId: 'TRAN1', expectedAmount: '2.60', expectedCurrency: 'USD' });

      expect(result.success).toBe(true);
      expect(result.status).toBe('SUCCEEDED');
      // The idempotency key must be the per-payment tran_id, not the 6-digit
      // approval code (apv), which is not guaranteed globally unique.
      expect(result.providerTransactionHash).toBe('TRAN1');
      expect(result.providerReference).toBe('123456');
    });

    it('uses a stable tran_id for transaction hash and reference when apv is absent', async () => {
      stubFetch(checkResponse({ payment_status_code: 0, payment_amount: 2.6, payment_currency: 'USD' }));
      const provider = new PayWayPaymentProvider();

      const first = await provider.verifyPayment({ providerPaymentId: 'TRAN1', expectedAmount: '2.60', expectedCurrency: 'USD' });
      const second = await provider.verifyPayment({ providerPaymentId: 'TRAN1', expectedAmount: '2.60', expectedCurrency: 'USD' });

      expect(first.providerTransactionHash).toBe('TRAN1');
      expect(first.providerReference).toBe('TRAN1');
      expect(second.providerTransactionHash).toBe(first.providerTransactionHash);
      expect(second.providerReference).toBe(first.providerReference);
    });

    it('returns PENDING (not FAILED) for payment_status_code 2', async () => {
      stubFetch(checkResponse({ payment_status_code: 2, payment_status: 'PENDING' }));
      const provider = new PayWayPaymentProvider();

      const result = await provider.verifyPayment({ providerPaymentId: 'TRAN1' });

      expect(result.success).toBe(false);
      expect(result.status).toBe('PENDING');
      expect(result.status).not.toBe('FAILED');
    });

    it('returns PENDING for an unknown payment_status_code', async () => {
      stubFetch(checkResponse({ payment_status_code: 99, payment_status: 'SOMETHING_NEW' }));
      const provider = new PayWayPaymentProvider();

      const result = await provider.verifyPayment({ providerPaymentId: 'TRAN1' });

      expect(result.success).toBe(false);
      expect(result.status).toBe('PENDING');
    });

    it('returns FAILED only for payment_status_code 3 (declined)', async () => {
      stubFetch(checkResponse({ payment_status_code: 3, payment_status: 'DECLINED' }));
      const provider = new PayWayPaymentProvider();

      const result = await provider.verifyPayment({ providerPaymentId: 'TRAN1' });

      expect(result.success).toBe(false);
      expect(result.status).toBe('FAILED');
    });

    it('returns CANCELLED with success false for payment_status_code 7', async () => {
      stubFetch(checkResponse({ payment_status_code: 7, payment_status: 'CANCELLED' }));
      const provider = new PayWayPaymentProvider();

      const result = await provider.verifyPayment({ providerPaymentId: 'TRAN1' });

      expect(result.success).toBe(false);
      expect(result.status).toBe('CANCELLED');
    });

    it('does not treat REFUNDED as FAILED', async () => {
      stubFetch(checkResponse({ payment_status_code: 4, payment_status: 'REFUNDED' }));
      const provider = new PayWayPaymentProvider();

      const result = await provider.verifyPayment({ providerPaymentId: 'TRAN1' });

      expect(result.success).toBe(false);
      expect(result.status).toBe('CANCELLED');
      expect(result.error?.toLowerCase()).toContain('refund');
    });

    it('returns PENDING when the API status code is not 0', async () => {
      stubFetch({ status: { code: '03', message: 'Transaction not found' } });
      const provider = new PayWayPaymentProvider();

      const result = await provider.verifyPayment({ providerPaymentId: 'TRAN1' });

      expect(result.success).toBe(false);
      expect(result.status).toBe('PENDING');
    });

    it('returns PENDING on network errors', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('fetch failed'); }));
      const provider = new PayWayPaymentProvider();

      const result = await provider.verifyPayment({ providerPaymentId: 'TRAN1' });

      expect(result.success).toBe(false);
      expect(result.status).toBe('PENDING');
    });

    it('returns PENDING when the response body is not JSON', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>oops</html>', { status: 502 })));
      const provider = new PayWayPaymentProvider();

      const result = await provider.getPaymentStatus({ providerPaymentId: 'TRAN1' });

      expect(result.success).toBe(false);
      expect(result.status).toBe('PENDING');
    });

    it('returns FAILED with an amount error on amount mismatch', async () => {
      stubFetch(checkResponse({ payment_status_code: 0, payment_amount: 3.0, payment_currency: 'USD' }));
      const provider = new PayWayPaymentProvider();

      const result = await provider.verifyPayment({
        providerPaymentId: 'TRAN1',
        expectedAmount: '5.00',
        expectedCurrency: 'USD'
      });

      expect(result.success).toBe(false);
      expect(result.status).toBe('FAILED');
      expect(result.error?.toLowerCase()).toContain('amount');
    });

    // ---- Milestone 3 regression tests ----

    it('never settles when the expected amount or currency is missing', async () => {
      stubFetch(checkResponse({ payment_status_code: 0, payment_amount: 2.6, payment_currency: 'USD' }));
      const provider = new PayWayPaymentProvider();

      const noAmount = await provider.verifyPayment({ providerPaymentId: 'TRAN1', expectedCurrency: 'USD' });
      expect(noAmount.success).toBe(false);
      expect(noAmount.status).toBe('PENDING');

      const noCurrency = await provider.verifyPayment({ providerPaymentId: 'TRAN1', expectedAmount: '2.60' });
      expect(noCurrency.success).toBe(false);
      expect(noCurrency.status).toBe('PENDING');
    });

    it('stays PENDING (never FAILED) when PayWay omits the paid amount', async () => {
      stubFetch(checkResponse({ payment_status_code: 0, payment_currency: 'USD' }));
      const provider = new PayWayPaymentProvider();

      const result = await provider.verifyPayment({
        providerPaymentId: 'TRAN1',
        expectedAmount: '2.60',
        expectedCurrency: 'USD'
      });

      // The customer may genuinely have paid; we simply cannot prove it yet.
      // FAILED here would release reserved stock on a real payment.
      expect(result.success).toBe(false);
      expect(result.status).toBe('PENDING');
      expect(result.status).not.toBe('FAILED');
    });

    it('compares money exactly instead of within a floating-point tolerance', async () => {
      // 0.1 + 0.2 style drift must not be forgiven: paying 2.599 against 2.60 is a mismatch.
      stubFetch(checkResponse({ payment_status_code: 0, payment_amount: 2.599, payment_currency: 'USD' }));
      const provider = new PayWayPaymentProvider();

      const result = await provider.verifyPayment({
        providerPaymentId: 'TRAN1',
        expectedAmount: '2.60',
        expectedCurrency: 'USD'
      });

      expect(result.success).toBe(false);
      expect(result.status).not.toBe('SUCCEEDED');
    });

    it('accepts an exact match expressed as a JSON number', async () => {
      stubFetch(checkResponse({ payment_status_code: 0, payment_amount: 2.6, payment_currency: 'USD' }));
      const provider = new PayWayPaymentProvider();

      const result = await provider.verifyPayment({
        providerPaymentId: 'TRAN1',
        expectedAmount: '2.60',
        expectedCurrency: 'usd'
      });

      expect(result.success).toBe(true);
      expect(result.status).toBe('SUCCEEDED');
    });

    it('returns FAILED when the paid currency differs from the expected currency', async () => {
      stubFetch(checkResponse({ payment_status_code: 0, payment_amount: 2.6, payment_currency: 'KHR' }));
      const provider = new PayWayPaymentProvider();

      const result = await provider.verifyPayment({
        providerPaymentId: 'TRAN1',
        expectedAmount: '2.60',
        expectedCurrency: 'USD'
      });

      expect(result.success).toBe(false);
      expect(result.status).toBe('FAILED');
      expect(result.error?.toLowerCase()).toContain('currency');
    });

    it('accepts the string "0" success code from check-transaction-2', async () => {
      stubFetch(checkResponse({ payment_status_code: 0, payment_amount: 2.6, payment_currency: 'USD' }, '0'));
      const provider = new PayWayPaymentProvider();

      const result = await provider.verifyPayment({
        providerPaymentId: 'TRAN1',
        expectedAmount: '2.60',
        expectedCurrency: 'USD'
      });

      expect(result.success).toBe(true);
      expect(result.status).toBe('SUCCEEDED');
    });

    it('parses the official YYYY-MM-DD HH:MM:SS transaction date', async () => {
      stubFetch(
        checkResponse({
          payment_status_code: 0,
          payment_amount: 2.6,
          payment_currency: 'USD',
          transaction_date: '2026-08-03 13:57:20'
        })
      );
      const provider = new PayWayPaymentProvider();

      const result = await provider.verifyPayment({
        providerPaymentId: 'TRAN1',
        expectedAmount: '2.60',
        expectedCurrency: 'USD'
      });

      expect(result.paidAt).toBeInstanceOf(Date);
      expect(result.paidAt?.toISOString()).toBe('2026-08-03T13:57:20.000Z');
    });

    it('generates distinct tran_ids for payments created in the same millisecond', async () => {
      const { calls } = stubFetch(GENERATE_QR_SUCCESS);
      const provider = new PayWayPaymentProvider();
      const frozen = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(frozen);

      try {
        await provider.createPayment(createParams({ reference: 'JR-DP-AAAA-1111' }));
        await provider.createPayment(createParams({ reference: 'JR-DP-BBBB-2222' }));
      } finally {
        nowSpy.mockRestore();
      }

      const first = calls[0].body.tran_id;
      const second = calls[1].body.tran_id;

      expect(first).not.toBe(second);
      expect(String(first).length).toBeLessThanOrEqual(20);
      expect(String(second).length).toBeLessThanOrEqual(20);
      // The reference's random tail must survive, so two different payments
      // stay distinguishable even when the timestamp is identical.
      expect(String(first)).toContain('1111');
      expect(String(second)).toContain('2222');
    });
  });

  describe('verifyWebhookPayload', () => {
    it('returns the payload only when a transaction id and status are present', () => {
      const valid = { tran_id: 'TRAN1', payment_status_code: 0 };
      expect(PayWayPaymentProvider.verifyWebhookPayload(valid, MERCHANT_ID)).toBe(valid);
      expect(PayWayPaymentProvider.verifyWebhookPayload({ payment_status_code: 0 }, MERCHANT_ID)).toBeNull();
      expect(PayWayPaymentProvider.verifyWebhookPayload({ tran_id: 'TRAN1' }, MERCHANT_ID)).toBeNull();
    });
  });

  describe('isPayWaySuccessCode', () => {
    it('treats "0", "00" and numeric 0 as success', () => {
      expect(isPayWaySuccessCode('0')).toBe(true);
      expect(isPayWaySuccessCode('00')).toBe(true);
      expect(isPayWaySuccessCode(0)).toBe(true);
      expect(isPayWaySuccessCode(' 0 ')).toBe(true);
    });

    it('treats every other value and absence as failure', () => {
      expect(isPayWaySuccessCode('1')).toBe(false);
      expect(isPayWaySuccessCode('03')).toBe(false);
      expect(isPayWaySuccessCode(3)).toBe(false);
      expect(isPayWaySuccessCode(undefined)).toBe(false);
      expect(isPayWaySuccessCode(null)).toBe(false);
      expect(isPayWaySuccessCode('')).toBe(false);
    });
  });

  describe('toMinorUnits', () => {
    it('normalizes strings and numbers to exact minor units', () => {
      expect(toMinorUnits('2.60')).toBe(260);
      expect(toMinorUnits(2.6)).toBe(260);
      expect(toMinorUnits('2.6')).toBe(260);
      expect(toMinorUnits('3')).toBe(300);
      expect(toMinorUnits('0.01')).toBe(1);
      expect(toMinorUnits(0)).toBe(0);
    });

    it('rejects values that carry more precision than the currency allows', () => {
      expect(toMinorUnits('2.605')).toBeNull();
      expect(toMinorUnits(2.599)).toBeNull();
    });

    it('rejects non-numeric, negative and non-finite input', () => {
      expect(toMinorUnits('abc')).toBeNull();
      expect(toMinorUnits('-1.00')).toBeNull();
      expect(toMinorUnits(-1)).toBeNull();
      expect(toMinorUnits(Number.NaN)).toBeNull();
      expect(toMinorUnits(Number.POSITIVE_INFINITY)).toBeNull();
      expect(toMinorUnits(undefined)).toBeNull();
      expect(toMinorUnits(null)).toBeNull();
    });
  });

  describe('parsePayWayTimestamp', () => {
    it('parses the documented YYYY-MM-DD HH:MM:SS format', () => {
      expect(parsePayWayTimestamp('2026-08-03 13:57:20')?.toISOString()).toBe('2026-08-03T13:57:20.000Z');
    });

    it('returns null for malformed or out-of-range values instead of rolling over', () => {
      expect(parsePayWayTimestamp('2026-08-03T13:57:20')).not.toBeNull();
      expect(parsePayWayTimestamp('not-a-date')).toBeNull();
      expect(parsePayWayTimestamp('2026-13-03 13:57:20')).toBeNull();
      expect(parsePayWayTimestamp('2026-02-30 13:57:20')).toBeNull();
      expect(parsePayWayTimestamp('2026-08-03 25:57:20')).toBeNull();
      expect(parsePayWayTimestamp(undefined)).toBeNull();
    });
  });

  describe('verifyCallbackSignature (official X-PAYWAY-HMAC-SHA512)', () => {
    // Mirrors the official PHP sample: ksort, concatenate values, HMAC-SHA512, base64.
    const callbackBody = {
      tran_id: '9065703303',
      apv: '544415',
      status: '0',
      original_amount: 0.01,
      original_currency: 'USD',
      payment_amount: 0.01,
      payment_currency: 'USD',
      transaction_date: '2026-08-03 13:57:20'
    };

    it('accepts a signature produced exactly as the official documentation describes', () => {
      const signed = generateCallbackHash(callbackBody, SECRET);

      expect(PayWayPaymentProvider.verifyCallbackSignature(callbackBody, SECRET, signed)).toBe(true);
    });

    it('is order-independent because fields are sorted by key', () => {
      const signed = generateCallbackHash(callbackBody, SECRET);
      const reordered = {
        transaction_date: callbackBody.transaction_date,
        payment_currency: callbackBody.payment_currency,
        tran_id: callbackBody.tran_id,
        status: callbackBody.status,
        apv: callbackBody.apv,
        payment_amount: callbackBody.payment_amount,
        original_currency: callbackBody.original_currency,
        original_amount: callbackBody.original_amount
      };

      expect(PayWayPaymentProvider.verifyCallbackSignature(reordered, SECRET, signed)).toBe(true);
    });

    it('rejects a tampered amount even with a valid-looking signature', () => {
      const signed = generateCallbackHash(callbackBody, SECRET);
      const tampered = { ...callbackBody, payment_amount: 100.0 };

      expect(PayWayPaymentProvider.verifyCallbackSignature(tampered, SECRET, signed)).toBe(false);
    });

    it('rejects a signature made with a different secret', () => {
      const signedWithWrongSecret = generateCallbackHash(callbackBody, 'someone_else');

      expect(PayWayPaymentProvider.verifyCallbackSignature(callbackBody, SECRET, signedWithWrongSecret)).toBe(false);
    });

    it('fails closed when the secret or the header signature is missing', () => {
      const signed = generateCallbackHash(callbackBody, SECRET);

      expect(PayWayPaymentProvider.verifyCallbackSignature(callbackBody, '', signed)).toBe(false);
      expect(PayWayPaymentProvider.verifyCallbackSignature(callbackBody, SECRET, undefined)).toBe(false);
      expect(PayWayPaymentProvider.verifyCallbackSignature(callbackBody, SECRET, '')).toBe(false);
      expect(PayWayPaymentProvider.verifyCallbackSignature(callbackBody, SECRET, null)).toBe(false);
    });

    it('exposes the exact header name the provider sends', () => {
      expect(PAYWAY_SIGNATURE_HEADER).toBe('x-payway-hmac-sha512');
    });
  });

  describe('formatPayWayAmount (canonical amount for body + hash)', () => {
    it('renders the minimal decimal form PayWay recomputes from the parsed number', () => {
      expect(formatPayWayAmount('2.60')).toBe('2.6');
      expect(formatPayWayAmount('5.00')).toBe('5');
      expect(formatPayWayAmount('0.01')).toBe('0.01');
      expect(formatPayWayAmount('10.5')).toBe('10.5');
      expect(formatPayWayAmount('0')).toBe('0');
      expect(formatPayWayAmount(5)).toBe('5');
      expect(formatPayWayAmount(2.6)).toBe('2.6');
    });

    it('keeps the two deposit/order serializations identical for the same amount', () => {
      // `order.total.toString()` yields "2.6"; `amount.toFixed(2)` yields "2.60".
      // Both must normalize to one string or the order and deposit paths would
      // sign different bytes for the same money.
      expect(formatPayWayAmount('2.6')).toBe(formatPayWayAmount('2.60'));
      expect(formatPayWayAmount('5')).toBe(formatPayWayAmount('5.00'));
    });

    it('drops the fractional part for KHR, which has no minor unit', () => {
      expect(formatPayWayAmount('20900.00', 0)).toBe('20900');
      expect(formatPayWayAmount('20900', 0)).toBe('20900');
      // Riel cannot carry a fraction.
      expect(formatPayWayAmount('20900.50', 0)).toBeNull();
    });

    it('rejects values it cannot represent, rather than silently rounding', () => {
      expect(formatPayWayAmount('2.605')).toBeNull();
      expect(formatPayWayAmount('')).toBeNull();
      expect(formatPayWayAmount('abc')).toBeNull();
      expect(formatPayWayAmount('-1')).toBeNull();
      expect(formatPayWayAmount(null)).toBeNull();
      expect(formatPayWayAmount(undefined)).toBeNull();
      expect(formatPayWayAmount({})).toBeNull();
    });

    it('strips redundant leading zeros without touching the magnitude', () => {
      expect(formatPayWayAmount('007.50')).toBe('7.5');
      expect(formatPayWayAmount('0.50')).toBe('0.5');
    });
  });

  describe('phpValueToString (PHP string cast used by the signature sample)', () => {
    it('omits null and undefined exactly like PHP (string)null', () => {
      expect(phpValueToString(null)).toBe('');
      expect(phpValueToString(undefined)).toBe('');
    });

    it('casts booleans the way PHP does, not the way JavaScript does', () => {
      // PHP: (string)true === "1", (string)false === ""
      expect(phpValueToString(true)).toBe('1');
      expect(phpValueToString(false)).toBe('');
    });

    it('renders numbers and strings by value, independent of JSON padding', () => {
      expect(phpValueToString(0.01)).toBe('0.01');
      expect(phpValueToString(0.1)).toBe('0.1');
      expect(phpValueToString(2.6)).toBe('2.6');
      expect(phpValueToString(0)).toBe('0');
      expect(phpValueToString('0')).toBe('0');
      expect(phpValueToString('USD')).toBe('USD');
    });

    it('JSON-encodes nested values', () => {
      expect(phpValueToString({ a: 1 })).toBe('{"a":1}');
      expect(phpValueToString([1, 2])).toBe('[1,2]');
    });

    it('produces identical signed material whether the wire carried 0.01 or 0.0100', () => {
      // Both decode to the same JS number, so the signature is stable even if a
      // provider serializes the amount with trailing zeros. Signing the DECODED
      // values (per the official sample) is what makes this safe.
      const fromPaddedWire = JSON.parse('{"payment_amount":0.0100,"tran_id":"T1"}');
      const fromPlainWire = JSON.parse('{"payment_amount":0.01,"tran_id":"T1"}');

      expect(generateCallbackHash(fromPaddedWire, SECRET)).toBe(
        generateCallbackHash(fromPlainWire, SECRET)
      );
    });
  });
});
