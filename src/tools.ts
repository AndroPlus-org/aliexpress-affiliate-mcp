import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  type AliExpressConfig,
  AliExpressApiError,
  asArray,
  callAffiliateApi,
  extractProducts,
  slimOrder,
  slimProduct,
  toMinorUnits,
} from "./aliexpress";
import { canonicalItemUrl, isAliExpressUrl, resolveAliExpressUrl } from "./urls";

export function configFromEnv(env: Env): AliExpressConfig {
  const missing = ["ALIEXPRESS_APP_KEY", "ALIEXPRESS_APP_SECRET", "ALIEXPRESS_TRACKING_ID"].filter(
    (k) => !(env as any)[k],
  );
  if (missing.length) throw new Error(`Workerのシークレットが未設定です: ${missing.join(", ")}`);
  return {
    appKey: env.ALIEXPRESS_APP_KEY,
    appSecret: env.ALIEXPRESS_APP_SECRET,
    trackingId: env.ALIEXPRESS_TRACKING_ID,
    currency: env.DEFAULT_CURRENCY || "JPY",
    language: env.DEFAULT_LANGUAGE || "JA",
    shipTo: env.DEFAULT_SHIP_TO || "JP",
  };
}

const json = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
});

const fail = (e: unknown) => ({
  isError: true,
  content: [
    {
      type: "text" as const,
      text:
        e instanceof AliExpressApiError
          ? `AliExpress APIエラー: ${e.message}${e.requestId ? ` (request_id: ${e.requestId})` : ""}`
          : `エラー: ${e instanceof Error ? e.message : String(e)}`,
    },
  ],
});

async function run<T>(fn: () => Promise<T>) {
  try {
    return json(await fn());
  } catch (e) {
    return fail(e);
  }
}

const READ = { readOnlyHint: true, openWorldHint: true } as const;

// 共通の入力
const localeShape = {
  currency: z.string().length(3).optional().describe("表示通貨（既定: JPY）。例: USD"),
  language: z.string().min(2).max(2).optional().describe("言語（既定: JA）。例: EN"),
  ship_to: z.string().length(2).optional().describe("配送先の国コード（既定: JP）。価格・配送可否に影響"),
};
const pageShape = {
  page: z.number().int().min(1).default(1).describe("ページ番号"),
  page_size: z.number().int().min(1).max(50).default(20).describe("1ページの件数（最大50）"),
};

function locale(cfg: AliExpressConfig, a: { currency?: string; language?: string; ship_to?: string }) {
  return {
    target_currency: (a.currency ?? cfg.currency).toUpperCase(),
    target_language: (a.language ?? cfg.language).toUpperCase(),
  };
}

function paging(result: any) {
  return {
    page: result?.current_page_no,
    total_pages: result?.total_page_no,
    total_records: result?.total_record_count,
  };
}

/** 商品IDの配列を productdetail.get でまとめて取得（20件ずつ） */
async function getDetails(cfg: AliExpressConfig, ids: string[], loc: { currency?: string; language?: string; ship_to?: string }) {
  const out = new Map<string, ReturnType<typeof slimProduct>>();
  for (let i = 0; i < ids.length; i += 20) {
    const chunk = ids.slice(i, i + 20);
    const result = await callAffiliateApi(cfg, "aliexpress.affiliate.productdetail.get", {
      product_ids: chunk.join(","),
      tracking_id: cfg.trackingId,
      country: (loc.ship_to ?? cfg.shipTo).toUpperCase(),
      ...locale(cfg, loc),
    });
    for (const p of extractProducts(result)) {
      const s = slimProduct(p);
      out.set(s.product_id, s);
    }
  }
  return out;
}

async function generateLinks(cfg: AliExpressConfig, urls: string[], linkType: 0 | 2) {
  const out = new Map<string, string>();
  for (let i = 0; i < urls.length; i += 20) {
    const chunk = urls.slice(i, i + 20);
    const result: any = await callAffiliateApi(cfg, "aliexpress.affiliate.link.generate", {
      promotion_link_type: linkType,
      source_values: chunk.join(","),
      tracking_id: cfg.trackingId,
    });
    for (const l of asArray(result?.promotion_links?.promotion_link ?? result?.promotion_links)) {
      if (l?.source_value && l?.promotion_link) out.set(l.source_value, l.promotion_link);
    }
  }
  return out;
}

export function createServer(env: Env) {
  const server = new McpServer({ name: "aliexpress-affiliate", version: "1.0.0" });
  const cfg = () => configFromEnv(env);

  // --- 記事更新向け：まとめて最新化 ---------------------------------------
  server.registerTool(
    "refresh_links",
    {
      title: "記事内リンクの一括最新化",
      description:
        "記事に貼ってあるAliExpressのURL（短縮アフィリエイトリンク s.click.aliexpress.com、商品URL、キャンペーンページ等）を渡すと、" +
        "1件ずつ現在の価格・セール前価格・割引率・クーポン・販売状況を調べ、自分のtracking_idで新しいアフィリエイトリンクを作り直す。" +
        "available=false は販売終了または配送不可の可能性がある商品。過去記事の価格・リンク更新に使う。",
      inputSchema: z.object({
        urls: z.array(z.string().url()).min(1).max(30).describe("記事内のAliExpressリンク"),
        link_type: z.enum(["normal", "hot"]).default("normal").describe("hot=ホット商品コミッションのリンク"),
        ...localeShape,
      }),
      annotations: READ,
    },
    (a) =>
      run(async () => {
        const c = cfg();
        const resolved = await Promise.all(a.urls.map((u) => resolveAliExpressUrl(u)));
        const ids = [...new Set(resolved.map((r) => r.product_id).filter((x): x is string => !!x))];
        const details = ids.length ? await getDetails(c, ids, a) : new Map();

        // 商品として取れなかったもの（キャンペーンページ・終了商品）はリンク生成APIで個別に作る
        const linkSources = new Set<string>();
        for (const r of resolved) {
          if (r.product_id && !details.get(r.product_id)?.affiliate_link) linkSources.add(canonicalItemUrl(r.product_id));
          else if (!r.product_id && r.final_url && isAliExpressUrl(r.final_url)) linkSources.add(r.final_url);
        }
        const links = linkSources.size
          ? await generateLinks(c, [...linkSources], a.link_type === "hot" ? 2 : 0).catch(() => new Map<string, string>())
          : new Map<string, string>();

        return resolved.map((r) => {
          if (r.product_id) {
            const d = details.get(r.product_id);
            return {
              input_url: r.input,
              kind: "product",
              product_id: r.product_id,
              available: !!d,
              ...(d ?? {}),
              affiliate_link: d?.affiliate_link ?? links.get(canonicalItemUrl(r.product_id)),
            };
          }
          return {
            input_url: r.input,
            kind: r.final_url && isAliExpressUrl(r.final_url) ? "page" : "unresolved",
            final_url: r.final_url,
            affiliate_link: r.final_url ? links.get(r.final_url) : undefined,
            note: r.error,
          };
        });
      }),
  );

  // --- 商品検索 -------------------------------------------------------------
  server.registerTool(
    "search_products",
    {
      title: "商品検索",
      description:
        "キーワードやカテゴリでAliExpressの商品を検索し、価格・割引・コミッション率・評価・販売数・アフィリエイトリンクを返す。",
      inputSchema: z.object({
        keywords: z.string().optional().describe("検索キーワード（英語のほうがヒットしやすい）"),
        category_ids: z.array(z.string()).optional().describe("カテゴリID（list_categoriesで取得）"),
        min_price: z.number().optional().describe("最低価格（表示通貨の単位）"),
        max_price: z.number().optional().describe("最高価格（表示通貨の単位）"),
        sort: z
          .enum(["SALE_PRICE_ASC", "SALE_PRICE_DESC", "LAST_VOLUME_ASC", "LAST_VOLUME_DESC"])
          .optional()
          .describe("並び順（LAST_VOLUME_DESC=売れ筋）"),
        delivery_days: z.enum(["3", "5", "7", "10"]).optional().describe("指定日数以内に届く商品に絞る"),
        ...pageShape,
        ...localeShape,
      }),
      annotations: READ,
    },
    (a) =>
      run(async () => {
        const c = cfg();
        if (!a.keywords && !a.category_ids?.length) throw new Error("keywords か category_ids のどちらかを指定してください");
        const result = await callAffiliateApi(c, "aliexpress.affiliate.product.query", {
          keywords: a.keywords,
          category_ids: a.category_ids?.join(","),
          // APIの価格フィルタは表示通貨の最小単位（USDならセント、JPYなら円）で指定
          min_sale_price: a.min_price != null ? toMinorUnits(a.min_price, locale(c, a).target_currency) : undefined,
          max_sale_price: a.max_price != null ? toMinorUnits(a.max_price, locale(c, a).target_currency) : undefined,
          sort: a.sort,
          delivery_days: a.delivery_days,
          page_no: a.page,
          page_size: a.page_size,
          ship_to_country: (a.ship_to ?? c.shipTo).toUpperCase(),
          tracking_id: c.trackingId,
          ...locale(c, a),
        });
        return { ...paging(result), products: extractProducts(result).map(slimProduct) };
      }),
  );

  server.registerTool(
    "hot_products",
    {
      title: "ホット商品（高コミッション）検索",
      description: "ホット商品（通常より高いコミッションが付く商品）をキーワード・カテゴリで探す。",
      inputSchema: z.object({
        keywords: z.string().optional(),
        category_ids: z.array(z.string()).optional(),
        sort: z.enum(["SALE_PRICE_ASC", "SALE_PRICE_DESC", "LAST_VOLUME_ASC", "LAST_VOLUME_DESC"]).optional(),
        ...pageShape,
        ...localeShape,
      }),
      annotations: READ,
    },
    (a) =>
      run(async () => {
        const c = cfg();
        const result = await callAffiliateApi(c, "aliexpress.affiliate.hotproduct.query", {
          keywords: a.keywords,
          category_ids: a.category_ids?.join(","),
          sort: a.sort,
          page_no: a.page,
          page_size: a.page_size,
          ship_to_country: (a.ship_to ?? c.shipTo).toUpperCase(),
          tracking_id: c.trackingId,
          ...locale(c, a),
        });
        return { ...paging(result), products: extractProducts(result).map(slimProduct) };
      }),
  );

  // --- 商品詳細 -------------------------------------------------------------
  server.registerTool(
    "get_product_details",
    {
      title: "商品詳細",
      description:
        "商品ID・商品URL・短縮リンクから、現在の価格・セール前価格・割引率・クーポン・評価・販売数・アフィリエイトリンクを取得する。",
      inputSchema: z.object({
        items: z.array(z.string()).min(1).max(50).describe("商品ID または AliExpressのURL"),
        ...localeShape,
      }),
      annotations: READ,
    },
    (a) =>
      run(async () => {
        const c = cfg();
        const ids: string[] = [];
        const unresolved: { input: string; error?: string }[] = [];
        for (const item of a.items) {
          if (/^\d{8,20}$/.test(item)) ids.push(item);
          else {
            const r = await resolveAliExpressUrl(item);
            if (r.product_id) ids.push(r.product_id);
            else unresolved.push({ input: item, error: r.error });
          }
        }
        const details = await getDetails(c, [...new Set(ids)], a);
        return {
          products: [...details.values()],
          not_found: ids.filter((id) => !details.has(id)),
          unresolved,
        };
      }),
  );

  // --- リンク生成 -----------------------------------------------------------
  server.registerTool(
    "generate_affiliate_links",
    {
      title: "アフィリエイトリンク生成",
      description:
        "AliExpressのURL（商品ページ・キャンペーンページ・ストアページなど）を自分のtracking_id付きのアフィリエイトリンクに変換する。",
      inputSchema: z.object({
        urls: z.array(z.string().url()).min(1).max(50),
        link_type: z.enum(["normal", "hot"]).default("normal"),
      }),
      annotations: READ,
    },
    (a) =>
      run(async () => {
        const c = cfg();
        const bad = a.urls.filter((u) => !isAliExpressUrl(u));
        const good = a.urls.filter((u) => isAliExpressUrl(u));
        const links = await generateLinks(c, good, a.link_type === "hot" ? 2 : 0);
        return {
          links: good.map((u) => ({ source_url: u, affiliate_link: links.get(u) ?? null })),
          rejected: bad,
        };
      }),
  );

  server.registerTool(
    "resolve_url",
    {
      title: "短縮リンクの展開",
      description: "s.click.aliexpress.com などの短縮リンクを展開し、遷移先URLと商品IDを返す（APIは呼ばない）。",
      inputSchema: z.object({ urls: z.array(z.string().url()).min(1).max(30) }),
      annotations: READ,
    },
    (a) => run(() => Promise.all(a.urls.map((u) => resolveAliExpressUrl(u)))),
  );

  // --- キャンペーン ---------------------------------------------------------
  server.registerTool(
    "list_promotions",
    {
      title: "開催中のキャンペーン一覧",
      description: "AliExpressが用意している特集・キャンペーン（featured promo）の名前・説明・対象商品数を返す。",
      inputSchema: z.object({}),
      annotations: READ,
    },
    () =>
      run(async () => {
        const result: any = await callAffiliateApi(cfg(), "aliexpress.affiliate.featuredpromo.get", {});
        return asArray(result?.promos?.promo ?? result?.promos).map((p: any) => ({
          name: p.promo_name,
          description: p.promo_desc,
          product_count: p.product_num,
        }));
      }),
  );

  server.registerTool(
    "promotion_products",
    {
      title: "キャンペーン対象商品",
      description: "list_promotions で得たキャンペーン名を指定し、その対象商品を返す。",
      inputSchema: z.object({
        promotion_name: z.string(),
        category_id: z.string().optional(),
        sort: z
          .enum([
            "commissionDesc",
            "priceAsc",
            "priceDesc",
            "volumeDesc",
            "discountDesc",
            "ratingDesc",
            "promotionTimeAsc",
            "promotionTimeDesc",
          ])
          .optional(),
        ...pageShape,
        ...localeShape,
      }),
      annotations: READ,
    },
    (a) =>
      run(async () => {
        const c = cfg();
        const result = await callAffiliateApi(c, "aliexpress.affiliate.featuredpromo.products.get", {
          promotion_name: a.promotion_name,
          category_id: a.category_id,
          sort: a.sort,
          page_no: a.page,
          page_size: a.page_size,
          country: (a.ship_to ?? c.shipTo).toUpperCase(),
          tracking_id: c.trackingId,
          ...locale(c, a),
        });
        return { ...paging(result), products: extractProducts(result).map(slimProduct) };
      }),
  );

  server.registerTool(
    "list_categories",
    {
      title: "カテゴリ一覧",
      description: "検索で使うカテゴリIDの一覧。keywordで名前を絞り込める（英語名）。",
      inputSchema: z.object({ keyword: z.string().optional().describe("例: phone, earphone, tablet") }),
      annotations: READ,
    },
    (a) =>
      run(async () => {
        const result: any = await callAffiliateApi(cfg(), "aliexpress.affiliate.category.get", {});
        const cats = asArray(result?.categories?.category ?? result?.categories).map((x: any) => ({
          id: String(x.category_id),
          name: x.category_name,
          parent_id: x.parent_category_id != null ? String(x.parent_category_id) : undefined,
        }));
        const kw = a.keyword?.toLowerCase();
        return kw ? cats.filter((x) => x.name?.toLowerCase().includes(kw)) : cats;
      }),
  );

  // --- 成果 -----------------------------------------------------------------
  server.registerTool(
    "list_orders",
    {
      title: "注文・報酬レポート",
      description:
        "アフィリエイト経由の注文と見込み報酬を期間で取得する。期間はAliExpress側の太平洋時間（PST/PDT）で解釈される。" +
        "同じ期間の合計（注文額・見込み報酬）も返す。金額は currency（通常USD）の通貨単位。",
      inputSchema: z.object({
        start: z.string().describe("開始日時 'YYYY-MM-DD' または 'YYYY-MM-DD HH:mm:ss'"),
        end: z.string().describe("終了日時 'YYYY-MM-DD' または 'YYYY-MM-DD HH:mm:ss'"),
        status: z
          .enum(["Payment Completed", "Buyer Confirmed Receipt", "Completed Settlement", "Invalid"])
          .default("Payment Completed"),
        time_type: z
          .enum(["Payment Completed Time", "Buyer Confirmed Receipt Time", "Completed Settlement Time"])
          .optional(),
        ...pageShape,
      }),
      annotations: READ,
    },
    (a) =>
      run(async () => {
        const toTs = (s: string, endOfDay: boolean) =>
          /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s} ${endOfDay ? "23:59:59" : "00:00:00"}` : s;
        const result: any = await callAffiliateApi(cfg(), "aliexpress.affiliate.order.list", {
          start_time: toTs(a.start, false),
          end_time: toTs(a.end, true),
          status: a.status,
          time_type: a.time_type,
          page_no: a.page,
          page_size: a.page_size,
        });
        const orders = asArray(result?.orders?.order ?? result?.orders).map(slimOrder);
        const sum = (k: "paid_amount" | "estimated_paid_commission") =>
          Math.round(orders.reduce((t, o: any) => t + (Number(o[k]) || 0), 0) * 100) / 100;
        return {
          ...paging(result),
          page_totals: {
            orders: orders.length,
            paid_amount: sum("paid_amount"),
            estimated_commission: sum("estimated_paid_commission"),
          },
          orders,
        };
      }),
  );

  return server;
}

