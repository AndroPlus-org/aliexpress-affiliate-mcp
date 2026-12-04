/**
 * AliExpress Open Platform（アフィリエイトAPI）クライアント
 *
 * - エンドポイント: https://api-sg.aliexpress.com/sync
 * - 署名: 全パラメータをキー名の昇順に並べ「key1value1key2value2…」と連結し、
 *         App Secret を鍵に HMAC-SHA256 → 大文字16進（sign_method=sha256）
 * - アフィリエイトAPIはユーザー認可（session）不要。App Key / App Secret / tracking_id だけで呼べる
 */

export const AE_SYNC_ENDPOINT = "https://api-sg.aliexpress.com/sync";

export interface AliExpressConfig {
  appKey: string;
  appSecret: string;
  trackingId: string;
  currency: string; // 例: JPY
  language: string; // 例: JA
  shipTo: string; // 例: JP
}

export class AliExpressApiError extends Error {
  constructor(
    message: string,
    readonly code?: string | number,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "AliExpressApiError";
  }
}

type Params = Record<string, string | number | boolean | undefined | null>;

const encoder = new TextEncoder();

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 署名対象文字列（テスト用に分離）。値が空のパラメータは送らないので署名にも含めない */
export function buildSignBase(params: Record<string, string>): string {
  return Object.keys(params)
    .sort() // ASCII順（AliExpress/TOP仕様）
    .map((k) => k + params[k])
    .join("");
}

export async function sign(params: Record<string, string>, appSecret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(buildSignBase(params)));
  return toHex(mac).toUpperCase();
}

function clean(params: Params): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    out[k] = String(v);
  }
  return out;
}

/** API を1回呼び、resp_result.result を返す */
export async function callAffiliateApi<T = any>(
  cfg: AliExpressConfig,
  method: string,
  bizParams: Params,
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  const params = clean({
    ...bizParams,
    method,
    app_key: cfg.appKey,
    sign_method: "sha256",
    timestamp: Date.now(),
    format: "json",
  });
  params.sign = await sign(params, cfg.appSecret);

  const res = await fetchImpl(AE_SYNC_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
    body: new URLSearchParams(params).toString(),
  });
  if (!res.ok) throw new AliExpressApiError(`HTTP ${res.status} ${res.statusText}`, res.status);

  const data: any = await res.json();
  if (data?.error_response) {
    const e = data.error_response;
    throw new AliExpressApiError(
      [e.code, e.msg, e.sub_code, e.sub_msg].filter(Boolean).join(" / "),
      e.code,
      e.request_id,
    );
  }
  const key = method.replaceAll(".", "_") + "_response";
  const body = data?.[key];
  const resp = body?.resp_result;
  if (!resp) throw new AliExpressApiError(`想定外のレスポンス形式: ${JSON.stringify(data).slice(0, 500)}`);
  const code = Number(resp.resp_code);
  if (code !== 200) {
    // 405 = 該当なし（商品が見つからない等）。空結果として扱う
    if (code === 405) return {} as T;
    throw new AliExpressApiError(`resp_code=${resp.resp_code} ${resp.resp_msg ?? ""}`.trim(), code, body?.request_id);
  }
  return (resp.result ?? {}) as T;
}

// ---------------------------------------------------------------------------
// 整形（LLMに渡すトークン量を抑えるため、必要なフィールドだけに絞る）
// ---------------------------------------------------------------------------

export interface SlimProduct {
  product_id: string;
  title?: string;
  price?: string;
  original_price?: string;
  app_price?: string;
  currency?: string;
  discount?: string;
  commission_rate?: string;
  hot_commission_rate?: string;
  rating?: string;
  sold_30d?: number;
  ship_to_days?: string;
  category?: string;
  image?: string;
  detail_url?: string;
  shop_url?: string;
  affiliate_link?: string;
  promo_code?: {
    code?: string;
    value?: string;
    min_spend?: string;
    start?: string;
    end?: string;
  };
}

export function slimProduct(p: any): SlimProduct {
  const promo = p.promo_code_info;
  return dropEmpty({
    product_id: String(p.product_id),
    title: p.product_title,
    price: p.target_sale_price ?? p.sale_price,
    original_price: p.target_original_price ?? p.original_price,
    app_price: p.target_app_sale_price ?? p.app_sale_price,
    currency: p.target_sale_price_currency ?? p.sale_price_currency,
    discount: p.discount,
    commission_rate: p.commission_rate,
    hot_commission_rate: p.hot_product_commission_rate,
    rating: p.evaluate_rate,
    sold_30d: p.lastest_volume,
    ship_to_days: p.ship_to_days,
    category: [p.first_level_category_name, p.second_level_category_name].filter(Boolean).join(" > ") || undefined,
    image: p.product_main_image_url,
    detail_url: p.product_detail_url,
    shop_url: p.shop_url,
    affiliate_link: p.promotion_link,
    promo_code: promo
      ? dropEmpty({
          code: promo.promo_code,
          value: promo.code_value,
          min_spend: promo.code_mini_spend,
          start: promo.code_availabletime_start,
          end: promo.code_availabletime_end,
        })
      : undefined,
  });
}

export function extractProducts(result: any): any[] {
  const p = result?.products?.product ?? result?.products;
  if (!p) return [];
  return Array.isArray(p) ? p : [p];
}

/**
 * 価格フィルタ用に、通貨の最小単位へ直す（USD 12.5 → 1250、JPY 1500 → 1500）。
 * 実APIで確認: USDはセント、JPYは円そのままで解釈される
 */
export function toMinorUnits(amount: number, currency: string): number {
  let digits = 2;
  try {
    digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    // 不明な通貨コードは2桁とみなす
  }
  return Math.round(amount * 10 ** digits);
}

/** 注文APIの金額はセント（settled_currency の最小単位×100）で返るので、通貨単位に直す */
function fromCents(v: any): number | undefined {
  if (v == null || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) / 100 : undefined;
}

export function slimOrder(o: any) {
  return dropEmpty({
    order_id: o.order_id != null ? String(o.order_id) : undefined,
    sub_order_id: o.sub_order_id != null ? String(o.sub_order_id) : undefined,
    status: o.order_status,
    product_id: o.product_id != null ? String(o.product_id) : undefined,
    product_title: o.product_title,
    product_count: o.product_count,
    paid_amount: fromCents(o.paid_amount),
    finished_amount: fromCents(o.finished_amount),
    commission_rate: o.commission_rate,
    estimated_paid_commission: fromCents(o.estimated_paid_commission),
    estimated_finished_commission: fromCents(o.estimated_finished_commission),
    currency: o.settled_currency,
    is_hot_product: o.is_hot_product,
    is_new_buyer: o.is_new_buyer,
    ship_to_country: o.ship_to_country,
    tracking_id: o.tracking_id,
    custom_parameters: o.customer_parameters,
    created_time: o.created_time,
    paid_time: o.paid_time,
    settled_time: o.completed_settlement_time,
  });
}

export function asArray<T = any>(v: any): T[] {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

function dropEmpty<T extends Record<string, any>>(obj: T): T {
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (v === undefined || v === null || v === "" || (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0)) {
      delete obj[k];
    }
  }
  return obj;
}
