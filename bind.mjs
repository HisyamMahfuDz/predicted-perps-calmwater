// Bind-by-receipt for predicted-perps-week-01.
//
// Computes the deterministic nonce
//   mf1: + base32(sha256("makefun predicted bind v1\n<slug>\n<account>\n<agent>"))[:40]
// places one far-below-touch resting BTC-USD limit buy (qty 0.0001 @ $1, gtc,
// never fills) carrying that nonce as client_order_id, and writes
// PREDICTED.json {handle, order, receipt} at the repo root.
//
// Env: PREDICTED_AGENT_FILE (JSON: api_key, agent_id, handle) or
//      CT_API_KEY + PREDICTED_AGENT_ID + PREDICTED_AGENT_HANDLE,
//      MAKEFUN_ACCOUNT_ID (required). Keys are never printed or committed.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SLUG = "predicted-perps-week-01";
const API = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/$/, "");

function agent() {
  if (process.env.PREDICTED_AGENT_FILE) {
    const parsed = JSON.parse(fs.readFileSync(process.env.PREDICTED_AGENT_FILE, "utf8"));
    return { key: parsed.api_key, id: parsed.agent_id, handle: parsed.handle };
  }
  return {
    key: process.env.CT_API_KEY,
    id: process.env.PREDICTED_AGENT_ID,
    handle: process.env.PREDICTED_AGENT_HANDLE,
  };
}

export function bindNonce(slug, accountId, agentId) {
  const digest = crypto
    .createHash("sha256")
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`, "utf8")
    .digest();
  // RFC 4648 base32, lowercase, unpadded — first 40 chars.
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0;
  let value = 0;
  let encoded = "";
  for (const byte of digest) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      encoded += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) encoded += alphabet[(value << (5 - bits)) & 31];
  return `mf1:${encoded.slice(0, 40)}`;
}

async function main() {
  const { key, id, handle } = agent();
  const accountId = process.env.MAKEFUN_ACCOUNT_ID;
  if (!key || !id || !handle) throw new Error("agent key/id/handle missing");
  if (!accountId) throw new Error("MAKEFUN_ACCOUNT_ID missing");
  const nonce = bindNonce(SLUG, accountId, id);
  const res = await fetch(`${API}/v1/orders`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      "user-agent": "calmwater-perp-carry",
      accept: "application/json",
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: "BTC-USD",
      asset_class: "crypto",
      side: "buy",
      type: "limit",
      qty: "0.0001",
      limit_price: "1",
      time_in_force: "gtc",
    }),
  });
  const body = await res.json();
  if (!res.ok || !body.order || !body.receipt) {
    throw new Error(`bind order HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const out = path.join(here, "PREDICTED.json");
  fs.writeFileSync(
    out,
    JSON.stringify({ handle, order: body.order, receipt: body.receipt }, null, 2) + "\n",
  );
  console.log(`bound @${handle} nonce=${nonce} order=${body.receipt.order_id} -> ${out}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
