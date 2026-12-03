import crypto from 'node:crypto';
import type {
  CreatePaymentParams,
  CreatePaymentResult,
  VerifyPaymentParams,
  VerifyPaymentResult,
  GetPaymentStatusParams,
  GetPaymentStatusResult,
  ExpirePaymentParams,
  ExpirePaymentResult
} from './provider.js';
import { BasePaymentProvider } from './provider.js';

interface PayWayConfig {
  environment: 'sandbox' | 'production';
  merchantId: string;
  apiKey: string;
  apiUrl: string;
  /** Secret used ONLY to verify the X-PAYWAY-HMAC-SHA512 callback signature. */
  webhookSecret: string;
  /** Currency the merchant sells in. PayWay refunds KHR-only payments in KHR. */
  baseCurrency: string;
}

interface PayWayPurchaseResponse {
  status?: {
    code?: string | number;
    message?: string;
    tran_id?: string;
    trace_id?: string;
  };
  message?: string;
  error?: string;
  qr_string?: string;
  qrString?: string;
  qr_image?: string;
  qrImage?: string;
  abapay_deeplink?: string;
  checkout_qr_url?: string;
  app_store?: string;
  play_store?: string;
  amount?: number;
  currency?: string;
}

interface PayWayCheckTransactionResponse {
  data?: {
    payment_status_code?: number;
    total_amount?: number;
    original_amount?: number;
    refund_amount?: number;
    discount_amount?: number;
    payment_amount?: number;
    payment_currency?: string;
    apv?: string;
    payment_status?: string;
    transaction_date?: string;
  };
  status?: {
    code?: string | number;
    message?: string;
    tran_id?: string;
  };
}

/**
 * PayWay callback body. Field names and types are taken from the official
 * callback sample (developer.payway.com.kh → ABA QR API → Overview).
 *
 * NOTE: the body itself carries NO signature. PayWay sends the signature in the
 * `X-PAYWAY-HMAC-SHA512` HTTP header, which must be checked separately with
 * {@link PayWayPaymentProvider.verifyCallbackSignature}.
 */
interface PayWayWebhookPayload {
  tran_id?: string;
  transaction_id?: string;
  apv?: string;
  status?: string | number;
  return_params?: string;
  original_amount?: number;
  original_currency?: string;
  payment_amount?: number;
  payment_currency?: string;
  total_amount?: number;
  discount_amount?: number;
  transaction_date?: string;
  first_name?: string;
  last_name?: string;
  email?: string;
  phone?: string;
  bank_ref?: string;
  payment_type?: string;
  payer_account?: string;
  bank_name?: string;
  card_source?: string;
  [key: string]: unknown;
}

const SANDBOX_BASE_URL = 'https://checkout-sandbox.payway.com.kh';
const PRODUCTION_BASE_URL = 'https://checkout.payway.com.kh';

const CONNECTIVITY_MESSAGE = 'ABA PayWay payment is blocked by provider connectivity or configuration.';
const MISSING_CONFIGURATION_MESSAGE = 'ABA PayWay payment is not configured. Set ABA_PAYWAY_MERCHANT_ID and ABA_PAYWAY_API_KEY.';

/** Header PayWay uses to carry the callback HMAC (official docs). */
export const PAYWAY_SIGNATURE_HEADER = 'x-payway-hmac-sha512';

function formatPayWayTime(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  const h = String(date.getUTCHours()).padStart(2, '0');
  const min = String(date.getUTCMinutes()).padStart(2, '0');
  const s = String(date.getUTCSeconds()).padStart(2, '0');
  return `${y}${m}${d}${h}${min}${s}`;
}

/**
 * Parses PayWay's `transaction_date` (`YYYY-MM-DD HH:MM:SS`).
 *
 * `new Date('2026-08-03 13:57:20')` is implementation-defined and returns
 * Invalid Date in V8, so the string is parsed field by field. PayWay does not
 * state whether the value is UTC or local; the sandbox behaves as UTC, so both
 * interpretations are produced and the caller can compare them against the
 * session window rather than silently trusting one.
 */
export function parsePayWayTimestamp(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== 'string') return null;

  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;

  const year = Number.parseInt(match[1] as string, 10);
  const month = Number.parseInt(match[2] as string, 10);
  const day = Number.parseInt(match[3] as string, 10);
  const hour = Number.parseInt(match[4] as string, 10);
  const minute = Number.parseInt(match[5] as string, 10);
  const second = Number.parseInt(match[6] as string, 10);

  if ([year, month, day, hour, minute, second].some((part) => Number.isNaN(part))) {
    return null;
  }

  const utc = Date.UTC(year, month - 1, day, hour, minute, second);
  const date = new Date(utc);
  if (Number.isNaN(date.getTime())) return null;

  // Reject out-of-range values that Date.UTC would silently roll over.
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return null;
  }

  return date;
}

/**
 * Converts a monetary value to integer minor units so comparisons are exact.
 *
 * Never compare money with floating point: `0.1 + 0.2 !== 0.3`. PayWay returns
 * JSON numbers and the DB stores `Decimal(18,2)`, so both sides are normalized
 * to whole cents and compared as integers.
 *
 * Returns null when the value is not a valid amount, or carries more precision
 * than the currency supports (e.g. `2.605`), which callers must treat as
 * unverifiable rather than as zero.
 */
export function toMinorUnits(value: unknown, decimals = 2): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    if (value < 0) return null;
    const scaled = Math.round(value * 10 ** decimals);
    // Guard against a value that cannot be represented at this precision.
    if (Math.abs(value * 10 ** decimals - scaled) > 1e-6) return null;
    return scaled;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;

    const [whole, fraction = ''] = trimmed.split('.');
    const padded = (fraction + '0'.repeat(decimals)).slice(0, decimals);
    const remainder = fraction.slice(decimals);
    if (/[1-9]/.test(remainder)) return null;

    const minor = Number.parseInt(whole + padded, 10);
    return Number.isSafeInteger(minor) ? minor : null;
  }

  return null;
}

/**
 * PayWay expresses "the API call succeeded" as status code 0. The QR API returns
 * the string "0"; check-transaction-2 has been observed returning "00" and the
 * numeric 0. All three mean success — anything else is not a success.
 */
export function isPayWaySuccessCode(code: unknown): boolean {
  if (code === undefined || code === null) return false;
  const normalized = String(code).trim();
  return normalized === '0' || normalized === '00';
}

/**
 * Renders an amount the way PayWay's own hashing expects: the minimal decimal
 * form that JavaScript/PHP produce for the same number (`"2.60"` -> `"2.6"`,
 * `"5.00"` -> `"5"`, `"20900.00"` KHR -> `"20900"`).
 *
 * This matters because `amount` is both sent in the JSON body AND fed into the
 * signature hash. Sending `"5.00"` while PayWay recomputes the hash from the
 * parsed number (`5`) would produce a different string and therefore a
 * different signature. Normalising here keeps the two paths that create
 * payments (orders and deposits) byte-identical for the same amount.
 *
 * Done with string manipulation rather than floats so no rounding can creep in.
 * Returns null when the value is not a plain non-negative decimal, or carries
 * more precision than the currency allows (e.g. `2.605` in USD).
 */
export function formatPayWayAmount(value: unknown, decimals = 2): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const trimmed = String(value).trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;

  const parts = trimmed.split('.');
  const wholeRaw = parts[0] ?? '0';
  const fraction = (parts[1] ?? '').replace(/0+$/, '');
  if (fraction.length > decimals) return null;

  const whole = wholeRaw.replace(/^0+(?=\d)/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}

/**
 * Reproduces PHP's string cast (`$b4hash .= $value`) used by the official
 * callback-signature sample.
 *
 * The reference implementation decodes the JSON body FIRST and then concatenates
 * the decoded values, so the signed material is derived from decoded values — not
 * from the raw request bytes. Verifying against the raw body would therefore
 * disagree with PayWay whenever a number is serialized with different padding
 * (e.g. `0.0100` parses to `0.01`).
 *
 * Differences from a naive `String(value)`:
 *  - null / undefined contribute nothing (PHP `(string)null === ""`)
 *  - `true` becomes "1", `false` becomes "" (JS would produce "true"/"false")
 *  - arrays/objects are JSON-encoded like `json_encode()`
 *
 * Known residual difference: PHP's `json_encode` escapes forward slashes (`\/`)
 * while `JSON.stringify` does not. No documented callback field is an array or
 * object, so this cannot affect a real PayWay notification; it is documented here
 * rather than silently guessed at.
 */
export function phpValueToString(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? '1' : '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * Builds the callback signature exactly as the official PHP sample does:
 * `ksort($response)` then concatenate every value, then
 * `base64(hash_hmac('sha512', $b4hash, $secretKey, true))`.
 */
export function generateCallbackHash(payload: Record<string, unknown>, secret: string): string {
  const concatenated = Object.keys(payload)
    .sort()
    .map((key) => phpValueToString(payload[key]))
    .join('');

  return crypto.createHmac('sha512', secret).update(concatenated).digest('base64');
}

function generateHash(apiKey: string, ...values: string[]): string {
  const concatenated = values.join('');
  return crypto.createHmac('sha512', apiKey).update(concatenated).digest('base64');
}

function isConnectivityError(message: string): boolean {
  return /fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPROTO|self[- ]signed|certificate|DEPTH_ZERO|tls|ssl|socket hang up|network/i.test(message);
}

function redactSensitive(message: string, apiKey?: string | null): string {
  return apiKey ? message.split(apiKey).join('[REDACTED]') : message;
}

function mapProviderError(error: unknown, fallback: string, apiKey?: string | null): string {
  const message = redactSensitive(error instanceof Error ? error.message : fallback, apiKey);
  return isConnectivityError(message) ? CONNECTIVITY_MESSAGE : message;
}

function logProviderError(operation: string, error: unknown, apiKey?: string | null): void {
  const detail = redactSensitive(error instanceof Error ? error.message : String(error), apiKey);
  if (isConnectivityError(detail)) {
    console.warn(`[PayWayPaymentProvider] ${operation} failed due to provider connectivity/TLS.`);
  } else {
    console.warn(`[PayWayPaymentProvider] ${operation} failed: ${detail}`);
  }
}

type PayWayMappedStatus = 'SUCCEEDED' | 'FAILED' | 'PENDING' | 'CANCELLED' | 'REFUNDED';

const DEFAULT_LIFETIME_MINUTES = 15;
const MIN_LIFETIME_MINUTES = 3;
const MAX_LIFETIME_MINUTES = 120;

function deriveLifetimeMinutes(expiresAt: Date | undefined, now: number = Date.now()): number {
  const expiresAtMs = expiresAt instanceof Date ? expiresAt.getTime() : Number.NaN;
  if (!Number.isFinite(expiresAtMs)) return DEFAULT_LIFETIME_MINUTES;
  const minutes = Math.ceil((expiresAtMs - now) / 60_000);
  return Math.min(MAX_LIFETIME_MINUTES, Math.max(MIN_LIFETIME_MINUTES, minutes));
}

/** The only route this application serves PayWay notifications on. */
export const PAYWAY_CALLBACK_PATH = '/api/payments/webhook/payway';

export type CallbackUrlResolution =
  | { ok: true; url: string }
  | { ok: false; reason: string };

/** Hostnames that can only resolve inside a container network or a developer machine. */
const INTERNAL_HOST_SUFFIXES = ['.local', '.internal', '.localdomain', '.docker', '.container', '.lan', '.home'];
const INTERNAL_HOSTNAMES = ['localhost', 'api', 'postgres', 'redis', 'db', 'database', 'miniapp', 'bot'];

function isPrivateIpv4(hostname: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return false;
  const octets = match.slice(1).map((part) => Number.parseInt(part, 10));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return true;
  const [a, b] = octets as [number, number, number, number];

  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * Validates a candidate PayWay callback URL.
 *
 * ABA posts the notification from its own network, so the URL must be a real
 * public HTTPS endpoint. Anything else either leaks internal topology
 * (`http://api:4000`, `http://postgres:5432`) or is unreachable from ABA, and in
 * both cases the merchant is silently denied automatic settlement.
 */
export function validatePayWayCallbackUrl(raw: string | undefined | null): CallbackUrlResolution {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) {
    return { ok: false, reason: 'ABA_PAYWAY_CALLBACK_URL is not set' };
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, reason: 'ABA_PAYWAY_CALLBACK_URL is not an absolute URL' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: `ABA_PAYWAY_CALLBACK_URL must use https (got ${parsed.protocol.replace(':', '')})` };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname) {
    return { ok: false, reason: 'ABA_PAYWAY_CALLBACK_URL has no hostname' };
  }

  if (INTERNAL_HOSTNAMES.includes(hostname)) {
    return { ok: false, reason: `ABA_PAYWAY_CALLBACK_URL points at the internal host "${hostname}"` };
  }

  if (hostname.startsWith('[') || hostname.includes(':')) {
    // IPv6 literal. Only reject the loopback/unspecified forms.
    const bare = hostname.replace(/^\[|\]$/g, '');
    if (bare === '::1' || bare === '::' || bare === '0:0:0:0:0:0:0:1') {
      return { ok: false, reason: 'ABA_PAYWAY_CALLBACK_URL points at a loopback address' };
    }
    return { ok: false, reason: 'ABA_PAYWAY_CALLBACK_URL must use a DNS hostname, not an IP literal' };
  }

  if (isPrivateIpv4(hostname)) {
    return { ok: false, reason: `ABA_PAYWAY_CALLBACK_URL points at a private address (${hostname})` };
  }

  if (INTERNAL_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    return { ok: false, reason: `ABA_PAYWAY_CALLBACK_URL points at a non-public domain (${hostname})` };
  }

  // A single-label host such as `api` or `api:4000` only resolves inside Compose.
  if (!hostname.includes('.')) {
    return { ok: false, reason: `ABA_PAYWAY_CALLBACK_URL host "${hostname}" is not a public domain name` };
  }

  const pathname = parsed.pathname.replace(/\/+$/, '');
  if (pathname !== PAYWAY_CALLBACK_PATH) {
    return {
      ok: false,
      reason: `ABA_PAYWAY_CALLBACK_URL must target ${PAYWAY_CALLBACK_PATH} (got ${pathname || '/'})`
    };
  }

  if (parsed.search || parsed.hash) {
    return { ok: false, reason: 'ABA_PAYWAY_CALLBACK_URL must not contain a query string or fragment' };
  }

  return { ok: true, url: `https://${parsed.host}${pathname}` };
}

/**
 * Resolves the callback URL strictly from `ABA_PAYWAY_CALLBACK_URL`.
 *
 * There is deliberately NO fallback to `API_URL`: inside Docker that is
 * `http://api:4000`, an internal hostname ABA can never reach, and sending it
 * would both leak internal topology and silently break automatic settlement.
 */
export function resolvePayWayCallbackUrl(): CallbackUrlResolution {
  return validatePayWayCallbackUrl(process.env.ABA_PAYWAY_CALLBACK_URL);
}

/**
 * Only an explicit provider decline maps to FAILED. Unknown codes stay PENDING
 * so that a later check-transaction-2 can still confirm the payment; mapping an
 * unknown code to FAILED would release reserved stock for a payment the customer
 * may have genuinely made.
 */
function mapPayWayStatus(statusCode: number | undefined, paymentStatus: string | undefined): PayWayMappedStatus {
  if (statusCode === 0 || paymentStatus === 'APPROVED') return 'SUCCEEDED';
  if (statusCode === 3 || paymentStatus === 'DECLINED') return 'FAILED';
  if (statusCode === 2 || paymentStatus === 'PENDING') return 'PENDING';
  if (statusCode === 7 || paymentStatus === 'CANCELLED') return 'CANCELLED';
  if (statusCode === 4 || paymentStatus === 'REFUNDED') return 'REFUNDED';
  return 'PENDING';
}

export class PayWayPaymentProvider extends BasePaymentProvider {
  readonly name = 'ABA PayWay Payment Provider';
  readonly providerType = 'ABA_PAYWAY' as const;

  private config: PayWayConfig | null = null;
  private configurationError: string | null = null;
  private tranIdSequence = 0;

  constructor() {
    super();
    this.initializeConfig();
  }

  private initializeConfig(): void {
    const environment = (process.env.ABA_PAYWAY_ENVIRONMENT?.trim() || 'sandbox') as 'sandbox' | 'production';
    const merchantId = process.env.ABA_PAYWAY_MERCHANT_ID?.trim() || '';
    const apiKey = process.env.ABA_PAYWAY_API_KEY?.trim() || '';
    const webhookSecret = process.env.ABA_PAYWAY_WEBHOOK_SECRET?.trim() || '';
    const baseCurrency = (process.env.ABA_PAYWAY_BASE_CURRENCY?.trim() || 'USD').toUpperCase();
    const configuredApiUrl = process.env.ABA_PAYWAY_API_URL?.trim() || '';

    const missing = [
      !merchantId ? 'ABA_PAYWAY_MERCHANT_ID' : null,
      !apiKey ? 'ABA_PAYWAY_API_KEY' : null
    ].filter((key): key is string => key !== null);

    if (missing.length > 0) {
      this.configurationError = missing.includes('ABA_PAYWAY_MERCHANT_ID')
        ? MISSING_CONFIGURATION_MESSAGE
        : `ABA PayWay configuration is incomplete. Missing: ${missing.join(', ')}.`;
      this.logConfiguration(environment, merchantId, 'unconfigured');
      return;
    }

    if (environment === 'production' && !webhookSecret) {
      console.warn(
        '[PayWayPaymentProvider] ABA_PAYWAY_WEBHOOK_SECRET is not set; the PayWay callback endpoint cannot verify X-PAYWAY-HMAC-SHA512 and must not accept callbacks. Payments will rely on polling check-transaction-2.'
      );
    }

    let apiUrl = configuredApiUrl;
    if (!apiUrl) {
      apiUrl = environment === 'production' ? PRODUCTION_BASE_URL : SANDBOX_BASE_URL;
    }

    this.config = {
      environment,
      merchantId,
      apiKey,
      apiUrl,
      webhookSecret,
      baseCurrency
    };
    this.logConfiguration(environment, merchantId, 'configured');
  }

  private logConfiguration(
    environment: string,
    merchantId: string,
    status: 'configured' | 'unconfigured'
  ): void {
    console.info('[PayWayPaymentProvider] configuration', {
      environment,
      merchantId: merchantId ? 'configured' : 'missing',
      status
    });
  }

  override isAvailable(): boolean {
    return this.config !== null && this.configurationError === null;
  }

  override getAvailabilityError(): string {
    return this.configurationError ?? MISSING_CONFIGURATION_MESSAGE;
  }

  /** True when callbacks can be authenticated (webhook secret configured). */
  get canVerifyCallbacks(): boolean {
    return Boolean(this.config?.webhookSecret);
  }

  private unavailableError(): string {
    return `ABA PayWay payment provider is not configured: ${this.getAvailabilityError()}`;
  }

  private endpoint(path: string): string {
    if (!this.config) throw new Error(this.unavailableError());
    return `${this.config.apiUrl}${path}`;
  }

  /**
   * Builds a collision-safe `tran_id` within PayWay's 20-character limit.
   *
   * The previous version kept only the first 10 characters of the reference and
   * appended a millisecond timestamp, which discarded the reference's random
   * suffix — two payments created in the same millisecond could collide. This
   * version keeps the reference's random tail, the millisecond stamp, AND a
   * per-process monotonic counter (8 + 8 + 2 = 18 characters).
   */
  private generateTranId(reference: string): string {
    const alnum = reference.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    const suffix = alnum.slice(-8);
    const stamp = Date.now().toString(36).toUpperCase().slice(-8);
    this.tranIdSequence = (this.tranIdSequence + 1) % 1296;
    const counter = this.tranIdSequence.toString(36).toUpperCase().padStart(2, '0');

    return `${stamp}${counter}${suffix}`.slice(0, 20);
  }

  async createPayment(params: CreatePaymentParams): Promise<CreatePaymentResult> {
    if (!this.isAvailable() || !this.config) {
      return { success: false, error: this.unavailableError() };
    }

    try {
      const reference = params.reference || this.generateReference();
      const reqTime = formatPayWayTime(new Date());
      const tranId = this.generateTranId(reference);
      const currency = params.currency.toUpperCase();
      const paymentOption = 'abapay_khqr';
      const purchaseType = 'purchase';
      const lifetime = deriveLifetimeMinutes(params.expiresAt);
      const qrImageTemplate = 'template3_color';

      if (currency !== this.config.baseCurrency) {
        return {
          success: false,
          error: `ABA PayWay only accepts ${this.config.baseCurrency} for this merchant; refusing to charge ${currency}.`
        };
      }

      // KHR has no minor unit; USD has two. Normalising the amount first means the
      // JSON body and the signature hash always carry the identical string.
      const amountDecimals = currency === 'KHR' ? 0 : 2;
      const amount = formatPayWayAmount(params.amount, amountDecimals);
      if (amount === null) {
        return {
          success: false,
          error: `Refusing to charge an amount PayWay cannot represent exactly: ${String(params.amount)} ${currency}.`
        };
      }

      // Fail closed. A payment created with a missing or unreachable callback URL
      // can never settle automatically, and silently sending ABA an internal host
      // (or nothing at all) turns a config mistake into a stuck order.
      const callback = resolvePayWayCallbackUrl();
      if (!callback.ok) {
        console.warn(`[PayWayPaymentProvider] ${callback.reason}; refusing to create a QR that cannot be settled automatically.`);
        return {
          success: false,
          error: `ABA PayWay is not ready: ${callback.reason}. Set a public HTTPS ABA_PAYWAY_CALLBACK_URL pointing at ${PAYWAY_CALLBACK_PATH}.`
        };
      }
      const encodedCallbackUrl = Buffer.from(callback.url).toString('base64');

      const firstName = (params.metadata?.firstName as string) || '';
      const lastName = (params.metadata?.lastName as string) || '';
      const email = (params.metadata?.email as string) || '';
      const phone = (params.metadata?.phone as string) || '';

      const hash = generateHash(
        this.config.apiKey,
        reqTime,                 // 1  req_time
        this.config.merchantId,  // 2  merchant_id
        tranId,                  // 3  tran_id
        amount,                  // 4  amount
        '',                      // 5  items
        firstName,               // 6  first_name
        lastName,                // 7  last_name
        email,                   // 8  email
        phone,                   // 9  phone
        purchaseType,            // 10 purchase_type
        paymentOption,           // 11 payment_option
        encodedCallbackUrl,      // 12 callback_url
        '',                      // 13 return_deeplink
        currency,                // 14 currency
        '',                      // 15 custom_fields
        reference,               // 16 return_params
        '',                      // 17 payout
        String(lifetime),        // 18 lifetime
        qrImageTemplate          // 19 qr_image_template
      );

      const requestBody = {
        req_time: reqTime,
        merchant_id: this.config.merchantId,
        tran_id: tranId,
        amount,
        currency,
        payment_option: paymentOption,
        purchase_type: purchaseType,
        lifetime,
        qr_image_template: qrImageTemplate,
        hash,
        first_name: firstName || undefined,
        last_name: lastName || undefined,
        email: email || undefined,
        phone: phone || undefined,
        callback_url: encodedCallbackUrl || undefined,
        return_params: reference
      };

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 30_000);

      let response: Response;
      try {
        response = await fetch(this.endpoint('/api/payment-gateway/v1/payments/generate-qr'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(requestBody),
          signal: controller.signal
        });
      } finally {
        clearTimeout(timeout);
      }

      const httpStatus = response.status;
      const contentType = response.headers.get('content-type') || '';

      if (contentType.includes('text/html')) {
        await response.text();
        console.warn(`[PayWayPaymentProvider] generate-qr returned HTML (HTTP ${httpStatus}), likely a merchant configuration issue.`);
        return {
          success: false,
          error: `PayWay returned an HTML page instead of JSON (HTTP ${httpStatus}). The merchant profile may not have the QR API enabled.`
        };
      }

      let rawBody: string;
      try {
        rawBody = await response.text();
      } catch {
        rawBody = '';
      }

      let parsed: PayWayPurchaseResponse;
      try {
        parsed = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        console.warn(`[PayWayPaymentProvider] generate-qr returned non-JSON (HTTP ${httpStatus}): ${rawBody.slice(0, 500)}`);
        return {
          success: false,
          error: `PayWay returned invalid JSON (HTTP ${httpStatus}). Raw: ${rawBody.slice(0, 200)}`
        };
      }

      const statusCode = parsed.status?.code;

      if (!isPayWaySuccessCode(statusCode)) {
        const codeStr = statusCode !== undefined && statusCode !== null ? String(statusCode) : 'unknown';
        const msgStr = parsed.status?.message || parsed.message || parsed.error || `PayWay rejected the request (HTTP ${httpStatus})`;
        console.warn(`[PayWayPaymentProvider] generate-qr failed: HTTP=${httpStatus} code=${codeStr} message=${msgStr}`);
        return {
          success: false,
          error: `PayWay error ${codeStr}: ${msgStr}`
        };
      }

      const qrCodeData = parsed.qr_string || parsed.qrString;
      const qrCodeImage = parsed.qr_image || parsed.qrImage;
      const abapayDeeplink = parsed.abapay_deeplink;
      const checkoutQrUrl = parsed.checkout_qr_url;

      return {
        success: true,
        paymentId: reference,
        // The local tran_id is authoritative for this payment; never adopt a
        // different id echoed by the provider.
        providerPaymentId: tranId,
        reference,
        expiresAt: params.expiresAt,
        qrCodeData,
        qrCodeImage,
        metadata: {
          tranId,
          reqTime,
          qrString: qrCodeData,
          qrCodeImage,
          abapayDeeplink,
          checkoutQrUrl,
          environment: this.config.environment
        }
      };
    } catch (error) {
      logProviderError('generate-qr', error, this.config?.apiKey);
      return {
        success: false,
        error: mapProviderError(error, 'Failed to generate ABA PayWay QR', this.config?.apiKey)
      };
    }
  }

  async verifyPayment(params: VerifyPaymentParams): Promise<VerifyPaymentResult> {
    return this.checkPaymentStatus(params, 'verifyPayment') as Promise<VerifyPaymentResult>;
  }

  async getPaymentStatus(params: GetPaymentStatusParams): Promise<GetPaymentStatusResult> {
    return this.checkPaymentStatus(params, 'getPaymentStatus') as Promise<GetPaymentStatusResult>;
  }

  private async checkPaymentStatus(
    params: VerifyPaymentParams | GetPaymentStatusParams,
    operation: 'verifyPayment' | 'getPaymentStatus'
  ): Promise<VerifyPaymentResult | GetPaymentStatusResult> {
    if (!this.isAvailable() || !this.config) {
      return {
        success: false,
        status: 'PENDING',
        error: this.unavailableError()
      };
    }

    const tranId = params.providerPaymentId;
    if (!tranId) {
      return {
        success: false,
        status: 'FAILED',
        error: 'Missing provider payment ID (tran_id) for status check'
      };
    }

    try {
      const reqTime = formatPayWayTime(new Date());

      const hash = generateHash(
        this.config.apiKey,
        reqTime,
        this.config.merchantId,
        tranId
      );

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15_000);

      let response: Response;
      try {
        response = await fetch(this.endpoint('/api/payment-gateway/v1/payments/check-transaction-2'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            req_time: reqTime,
            merchant_id: this.config.merchantId,
            tran_id: tranId,
            hash
          }),
          signal: controller.signal
        });
      } finally {
        clearTimeout(timeout);
      }

      let parsed: PayWayCheckTransactionResponse;
      try {
        const body = await response.text();
        parsed = body ? JSON.parse(body) : {};
      } catch {
        parsed = {};
      }

      if (!isPayWaySuccessCode(parsed.status?.code)) {
        const code = parsed.status?.code;
        const message = parsed.status?.message || 'Transaction not found';
        return {
          success: false,
          status: 'PENDING',
          providerPaymentId: tranId,
          error: `PayWay check error ${code}: ${message}`
        };
      }

      const data = parsed.data;
      if (!data) {
        return {
          success: false,
          status: 'PENDING',
          providerPaymentId: tranId,
          error: 'PayWay returned empty transaction data'
        };
      }

      const payWayStatus = mapPayWayStatus(data.payment_status_code, data.payment_status);

      if (payWayStatus === 'SUCCEEDED') {
        const verified = this.validateSettledAmount(tranId, data, params);
        if (verified) return verified;

        // tran_id is unique per payment and stable across responses; the 6-digit
        // `apv` approval code is not guaranteed globally unique, so it must never
        // be used as the idempotency key for a wallet credit.
        const parsedPaidAt = parsePayWayTimestamp(data.transaction_date);

        return {
          success: true,
          status: 'SUCCEEDED',
          providerPaymentId: tranId,
          providerTransactionHash: tranId,
          providerReference: data.apv?.trim() || tranId,
          paidAt: parsedPaidAt ?? new Date(),
          amount: data.payment_amount?.toString(),
          currency: data.payment_currency
        };
      }

      const common = {
        success: false,
        providerPaymentId: tranId,
        amount: data.payment_amount?.toString(),
        currency: data.payment_currency
      };

      switch (payWayStatus) {
        case 'FAILED':
          return { ...common, status: 'FAILED', error: `PayWay declined this payment (${data.payment_status ?? data.payment_status_code})` };
        case 'CANCELLED':
          return { ...common, status: 'CANCELLED', error: `PayWay status: ${data.payment_status ?? 'CANCELLED'}` };
        case 'REFUNDED':
          return { ...common, status: 'CANCELLED', error: 'PayWay transaction was refunded' };
        default:
          return { ...common, status: 'PENDING', error: 'PayWay has not confirmed this payment yet' };
      }
    } catch (error) {
      logProviderError(operation, error, this.config.apiKey);
      return {
        success: false,
        status: 'PENDING',
        providerPaymentId: tranId,
        error: mapProviderError(error, 'Failed to verify payment with ABA PayWay', this.config.apiKey)
      };
    }
  }

  /**
   * Confirms the provider actually collected the expected amount in the expected
   * currency. Returns a rejection result, or null when the payment may settle.
   *
   * Two distinct outcomes are important:
   *  - fields MISSING      -> PENDING. The payment may be fine; we simply cannot
   *                           prove it yet. Settling would be a guess, and
   *                           marking FAILED would wrongly release stock.
   *  - fields MISMATCHED   -> FAILED. The provider authoritatively says a
   *                           different amount/currency was paid.
   */
  private validateSettledAmount(
    tranId: string,
    data: NonNullable<PayWayCheckTransactionResponse['data']>,
    params: VerifyPaymentParams | GetPaymentStatusParams
  ): VerifyPaymentResult | GetPaymentStatusResult | null {
    if (!this.config) return null;

    const expectedAmount = params.expectedAmount;
    const expectedCurrency = params.expectedCurrency;

    // Without an expected amount there is nothing to check the payment against,
    // so a "success" must never be reported.
    if (expectedAmount === undefined || expectedCurrency === undefined) {
      return {
        success: false,
        status: 'PENDING',
        providerPaymentId: tranId,
        error: 'Cannot confirm payment without an expected amount and currency'
      };
    }

    const expectedMinor = toMinorUnits(expectedAmount);
    const paidMinor = toMinorUnits(data.payment_amount);

    if (expectedMinor === null) {
      return {
        success: false,
        status: 'PENDING',
        providerPaymentId: tranId,
        error: 'Expected amount is not a valid monetary value'
      };
    }

    if (data.payment_amount === undefined || data.payment_amount === null) {
      return {
        success: false,
        status: 'PENDING',
        providerPaymentId: tranId,
        error: 'PayWay did not report a paid amount yet'
      };
    }

    if (paidMinor === null) {
      return {
        success: false,
        status: 'PENDING',
        providerPaymentId: tranId,
        error: 'PayWay reported a paid amount that cannot be compared exactly'
      };
    }

    if (paidMinor !== expectedMinor) {
      return {
        success: false,
        status: 'FAILED',
        providerPaymentId: tranId,
        amount: data.payment_amount?.toString(),
        currency: data.payment_currency,
        error: `Paid amount (${data.payment_amount}) does not match the expected amount (${expectedAmount})`
      };
    }

    if (data.payment_currency === undefined || data.payment_currency === null) {
      return {
        success: false,
        status: 'PENDING',
        providerPaymentId: tranId,
        error: 'PayWay did not report a paid currency yet'
      };
    }

    if (data.payment_currency.trim().toUpperCase() !== expectedCurrency.trim().toUpperCase()) {
      return {
        success: false,
        status: 'FAILED',
        providerPaymentId: tranId,
        amount: data.payment_amount?.toString(),
        currency: data.payment_currency,
        error: `Paid currency (${data.payment_currency}) does not match the expected currency (${expectedCurrency})`
      };
    }

    // A KHR payment refunded in USD (or vice versa) cannot be reconciled as income.
    if (data.payment_currency.trim().toUpperCase() !== this.config.baseCurrency) {
      return {
        success: false,
        status: 'PENDING',
        providerPaymentId: tranId,
        error: `PayWay payment currency (${data.payment_currency}) is not the merchant base currency (${this.config.baseCurrency})`
      };
    }

    return null;
  }

  async expirePayment(_params: ExpirePaymentParams): Promise<ExpirePaymentResult> {
    if (!this.isAvailable()) {
      return { success: false, error: this.unavailableError() };
    }
    return { success: true };
  }

  /**
   * Extracts the transaction id from a PayWay callback body.
   *
   * The body is NOT authenticated on its own — use {@link verifyCallbackSignature}
   * with the `X-PAYWAY-HMAC-SHA512` header first. Even then the body is only a
   * trigger: the authoritative payment state must be read from
   * check-transaction-2 before any wallet or order change.
   */
  static verifyWebhookPayload(
    payload: PayWayWebhookPayload,
    _expectedMerchantId: string
  ): PayWayWebhookPayload | null {
    if (!payload || typeof payload !== 'object') return null;

    if (!payload.tran_id && !payload.transaction_id) {
      return null;
    }

    if (payload.payment_status_code === undefined && payload.status === undefined) {
      return null;
    }

    return payload;
  }

  /**
   * Verifies the official PayWay callback signature.
   *
   * Per developer.payway.com.kh (ABA QR API → Overview → "Verify Callback
   * Signature"), PayWay sends `X-PAYWAY-HMAC-SHA512` containing
   * base64(HMAC-SHA512(values sorted by key, concatenated, secretKey)).
   *
   * Returns false — never throws — when the secret or signature is absent, so a
   * caller can treat every failure mode as "reject".
   */
  static verifyCallbackSignature(
    payload: Record<string, unknown>,
    secret: string,
    receivedSignature: string | undefined | null
  ): boolean {
    if (!secret || !receivedSignature) return false;
    if (!payload || typeof payload !== 'object') return false;

    const expected = generateCallbackHash(payload, secret);
    const expectedBuffer = Buffer.from(expected, 'utf8');
    const receivedBuffer = Buffer.from(receivedSignature.trim(), 'utf8');

    if (expectedBuffer.length !== receivedBuffer.length) return false;

    return crypto.timingSafeEqual(expectedBuffer, receivedBuffer);
  }

  static clearMockData(): void {
    // Real provider has no in-memory payment state.
  }
}

export type { PayWayWebhookPayload };
