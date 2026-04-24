import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import fetch from "node-fetch";

// ─── Config ───────────────────────────────────────────────────────────────────
const KEEPA_KEY = process.env.KEEPA_API_KEY;
const PORT = process.env.PORT || 3000;
const KEEPA_BASE = "https://api.keepa.com";

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Keepa stores prices in cents, -1 = not available
function toUSD(keepaPrice) {
  if (!keepaPrice || keepaPrice < 0) return null;
  return (keepaPrice / 100).toFixed(2);
}

// Keepa timestamps are minutes since Jan 1 2011
function keepaTimeToDate(keepaMin) {
  const KEEPA_EPOCH = new Date("2011-01-01T00:00:00Z").getTime();
  return new Date(KEEPA_EPOCH + keepaMin * 60 * 1000);
}

// Extract last N days of price data from a Keepa CSV array
// CSV format: [timestamp, value, timestamp, value, ...]
function getRecentPrices(csvArray, days = 90) {
  if (!csvArray || csvArray.length < 2) return [];
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const prices = [];
  for (let i = 0; i < csvArray.length - 1; i += 2) {
    const date = keepaTimeToDate(csvArray[i]);
    const price = csvArray[i + 1];
    if (date.getTime() > cutoff && price > 0) {
      prices.push({ date: date.toISOString().split("T")[0], price: price / 100 });
    }
  }
  return prices;
}

// Extract last N days of BSR data
function getRecentBSR(csvArray, days = 90) {
  if (!csvArray || csvArray.length < 2) return [];
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const ranks = [];
  for (let i = 0; i < csvArray.length - 1; i += 2) {
    const date = keepaTimeToDate(csvArray[i]);
    const bsr = csvArray[i + 1];
    if (date.getTime() > cutoff && bsr > 0) {
      ranks.push({ date: date.toISOString().split("T")[0], bsr });
    }
  }
  return ranks;
}

// Fetch product data from Keepa REST API
async function fetchKeepaProduct(asin, options = {}) {
  const params = new URLSearchParams({
    key: KEEPA_KEY,
    domain: 1,           // amazon.com
    asin,
    stats: 90,           // 90-day stats
    history: 1,          // price/BSR history
    offers: 20,          // up to 20 live offers
    buybox: 1,           // buy box history
    rating: 1,           // review count history
    ...options,
  });

  const res = await fetch(`${KEEPA_BASE}/product?${params}`);
  if (!res.ok) throw new Error(`Keepa API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  if (!data.products || data.products.length === 0) throw new Error(`No product found for ASIN ${asin}`);
  return data.products[0];
}

// Score a product against your 8 FBA criteria
function scoreProduct(product, criteria = {}) {
  const {
    maxBSR = 50000,
    minMonthlySales = 100,
    maxPriceSwing = 10,
    minSellers = 4,
    maxSellers = 10,
  } = criteria;

  const csv = product.csv || [];
  const stats = product.stats || {};

  // BSR
  const currentBSR = stats.current?.[3] || null;
  const bsrHistory = getRecentBSR(csv[3], 90);
  const avgBSR = bsrHistory.length > 0
    ? Math.round(bsrHistory.reduce((s, x) => s + x.bsr, 0) / bsrHistory.length)
    : null;

  // Buy box prices (csv[18] = buy box price history)
  const buyBoxPrices = getRecentPrices(csv[18], 90);
  const bbPriceValues = buyBoxPrices.map((x) => x.price).filter((p) => p > 0);
  const bbMin = bbPriceValues.length > 0 ? Math.min(...bbPriceValues) : null;
  const bbMax = bbPriceValues.length > 0 ? Math.max(...bbPriceValues) : null;
  const priceSwing = bbMin !== null && bbMax !== null ? +(bbMax - bbMin).toFixed(2) : null;
  const avgBBPrice = bbPriceValues.length > 0
    ? +(bbPriceValues.reduce((s, x) => s + x, 0) / bbPriceValues.length).toFixed(2)
    : null;

  // Amazon on buy box (csv[0] = Amazon price history; if Amazon has prices recently, they hold BB)
  const amazonPrices = getRecentPrices(csv[0], 30);
  const amazonOnBuyBox = amazonPrices.some((p) => p.price > 0);

  // Seller count (from live offers)
  const offers = product.offers || [];
  const liveOffers = offers.filter((o) => o.condition === 1 && o.isShipping === false); // new condition
  const sellerCount = offers.length; // total live new offers ≈ seller count

  // Monthly sales estimate from monthlySold (if available) or BSR estimate
  const monthlySold = product.monthlySold || null;

  // Root category
  const rootCategory = product.rootCategory || "";
  const isHouseholdKitchen =
    rootCategory === "1055398" || // Home & Kitchen
    rootCategory === "468642" ||  // Health & Household
    (product.categoryTree || []).some(
      (c) => c.name?.toLowerCase().includes("kitchen") || c.name?.toLowerCase().includes("household")
    );

  // Build pass/fail for each criterion
  const checks = {
    bsr_under_50k: {
      pass: currentBSR !== null && currentBSR < maxBSR,
      value: currentBSR,
      label: `Current BSR: ${currentBSR?.toLocaleString() ?? "N/A"}`,
    },
    monthly_sales_100_plus: {
      pass: monthlySold !== null ? monthlySold >= minMonthlySales : null,
      value: monthlySold,
      label: `Est. monthly sold: ${monthlySold ?? "N/A (use BSR estimate)"}`,
    },
    amazon_not_on_buybox: {
      pass: !amazonOnBuyBox,
      value: !amazonOnBuyBox,
      label: `Amazon on buy box (last 30d): ${amazonOnBuyBox ? "YES ⚠️" : "No ✓"}`,
    },
    price_swing_under_10: {
      pass: priceSwing !== null && priceSwing <= maxPriceSwing,
      value: priceSwing,
      label: `Buy box price swing (90d): $${priceSwing ?? "N/A"} (min $${bbMin} / max $${bbMax})`,
    },
    seller_count_4_to_10: {
      pass: sellerCount >= minSellers && sellerCount <= maxSellers,
      value: sellerCount,
      label: `Live seller count: ${sellerCount}`,
    },
    household_kitchen_category: {
      pass: isHouseholdKitchen,
      value: rootCategory,
      label: `Category: ${(product.categoryTree || []).map((c) => c.name).join(" > ") || rootCategory}`,
    },
  };

  const passCount = Object.values(checks).filter((c) => c.pass === true).length;
  const totalChecks = Object.values(checks).filter((c) => c.pass !== null).length;

  return {
    asin: product.asin,
    title: product.title,
    currentBSR,
    avgBSR90d: avgBSR,
    avgBuyBoxPrice: avgBBPrice,
    priceSwing90d: priceSwing,
    sellerCount,
    monthlySold,
    amazonOnBuyBox,
    checks,
    score: `${passCount}/${totalChecks} criteria passed`,
    recommendation: passCount >= 5 ? "✅ Strong candidate" : passCount >= 3 ? "⚠️ Review carefully" : "❌ Does not meet criteria",
  };
}

// ─── MCP Server ───────────────────────────────────────────────────────────────

function createMcpServer() {
  const server = new McpServer({
    name: "keepa-fba-research",
    version: "1.0.0",
  });

  // Tool 1: Check a single ASIN against all 8 FBA criteria
  server.tool(
    "check_asin",
    "Check a single Amazon ASIN against your 8 FBA criteria using live Keepa data. Returns BSR, buy box price history, seller count, Amazon buy box status, and a pass/fail score.",
    {
      asin: z.string().describe("Amazon ASIN (10-character code, e.g. B08XYZ12345)"),
    },
    async ({ asin }) => {
      const product = await fetchKeepaProduct(asin.trim().toUpperCase());
      const result = scoreProduct(product);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // Tool 2: Check multiple ASINs at once
  server.tool(
    "check_multiple_asins",
    "Check up to 10 ASINs at once against your 8 FBA criteria. Returns a ranked summary sorted by how many criteria each product passes.",
    {
      asins: z.array(z.string()).min(1).max(10).describe("Array of Amazon ASINs to check"),
    },
    async ({ asins }) => {
      const results = [];
      for (const asin of asins) {
        try {
          const product = await fetchKeepaProduct(asin.trim().toUpperCase());
          results.push(scoreProduct(product));
        } catch (err) {
          results.push({ asin, error: err.message });
        }
      }
      // Sort by pass count descending
      results.sort((a, b) => {
        const aCount = Object.values(a.checks || {}).filter((c) => c.pass === true).length;
        const bCount = Object.values(b.checks || {}).filter((c) => c.pass === true).length;
        return bCount - aCount;
      });
      return {
        content: [{ type: "text", text: JSON.stringify(results, null, 2) }],
      };
    }
  );

  // Tool 3: Get raw BSR + price history for an ASIN (for deep research)
  server.tool(
    "get_price_bsr_history",
    "Get the full 90-day BSR and buy box price history for an ASIN. Useful for spotting trends, seasonality, and price wars.",
    {
      asin: z.string().describe("Amazon ASIN"),
      days: z.number().min(7).max(365).default(90).describe("Number of days of history to return"),
    },
    async ({ asin, days }) => {
      const product = await fetchKeepaProduct(asin.trim().toUpperCase());
      const csv = product.csv || [];
      const bsrHistory = getRecentBSR(csv[3], days);
      const buyBoxHistory = getRecentPrices(csv[18], days);
      const amazonHistory = getRecentPrices(csv[0], days);
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            asin: product.asin,
            title: product.title,
            bsr_history: bsrHistory,
            buybox_price_history: buyBoxHistory,
            amazon_price_history: amazonHistory,
            summary: {
              bsr_current: product.stats?.current?.[3],
              bsr_avg_90d: bsrHistory.length > 0
                ? Math.round(bsrHistory.reduce((s, x) => s + x.bsr, 0) / bsrHistory.length)
                : null,
              buybox_price_min: buyBoxHistory.length > 0
                ? Math.min(...buyBoxHistory.map((x) => x.price))
                : null,
              buybox_price_max: buyBoxHistory.length > 0
                ? Math.max(...buyBoxHistory.map((x) => x.price))
                : null,
            },
          }, null, 2),
        }],
      };
    }
  );

  // Tool 4: Search products in a category with filters
  server.tool(
    "find_products_in_category",
    "Search Keepa for products in a category that match your FBA criteria filters (BSR range, min monthly sales, price range). Returns up to 20 matching ASINs to investigate.",
    {
      category_node_id: z.string().default("1055398").describe("Amazon category node ID. Default 1055398 = Home & Kitchen. Use 468642 for Health & Household."),
      max_bsr: z.number().default(50000).describe("Maximum BSR to include"),
      min_price_cents: z.number().default(1500).describe("Minimum price in cents (1500 = $15.00)"),
      max_price_cents: z.number().default(5000).describe("Maximum price in cents (5000 = $50.00)"),
      min_rating_count: z.number().default(10).describe("Minimum number of reviews"),
      max_rating_count: z.number().default(500).describe("Maximum reviews (keep low for low competition)"),
    },
    async ({ category_node_id, max_bsr, min_price_cents, max_price_cents, min_rating_count, max_rating_count }) => {
      const params = new URLSearchParams({
        key: KEEPA_KEY,
        domain: 1,
        category: category_node_id,
        productType: 0,
        current_SALES_gte: 1,
        current_SALES_lte: max_bsr,
        current_NEW_gte: min_price_cents,
        current_NEW_lte: max_price_cents,
        current_COUNT_REVIEWS_gte: min_rating_count,
        current_COUNT_REVIEWS_lte: max_rating_count,
        perPage: 20,
        page: 0,
        sort: "current_SALES",
        sortAscending: true,
      });

      const res = await fetch(`${KEEPA_BASE}/query?${params}`);
      if (!res.ok) throw new Error(`Keepa search error: ${res.status}`);
      const data = await res.json();
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            total_found: data.totalResults,
            asins_returned: data.asinList || [],
            tip: "Run check_multiple_asins on these ASINs to score them against your 8 FBA criteria.",
          }, null, 2),
        }],
      };
    }
  );

  return server;
}

// ─── Express HTTP Server ───────────────────────────────────────────────────────

const app = express();
app.use(express.json());

// Health check
app.get("/", (req, res) => {
  res.json({ status: "ok", service: "keepa-mcp-server", version: "1.0.0" });
});

// MCP endpoint — Claude connects here
app.all("/mcp", async (req, res) => {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  res.on("close", () => transport.close());
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

app.listen(PORT, () => {
  console.log(`Keepa MCP server running on port ${PORT}`);
  console.log(`MCP endpoint: http://localhost:${PORT}/mcp`);
  if (!KEEPA_KEY) {
    console.warn("⚠️  KEEPA_API_KEY env var is not set!");
  }
});
