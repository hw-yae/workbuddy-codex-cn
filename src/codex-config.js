import { descriptor } from "./panel/panel.mjs";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { MODEL_PREFIX } from "./constants.js";
import { busyLabel } from "./upstream.js";

function codexHome() {return process.env.CODEX_HOME || path.join(os.homedir(),".codex");}
function loadNativeModels() {
  const p = path.join(codexHome(), "models_cache.json");
  try {
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    if (Array.isArray(j?.models) && j.models.length) return j.models;
  } catch { /* absent / malformed */ }
  return null;
}

function neutralTemplate() {
  // Minimal-but-complete native-shaped template used when models_cache.json is
  // unavailable. Kept deliberately conservative.
  return {
    slug: "gpt-5.1", display_name: "GPT-5.1", description: "OpenAI model",
    default_reasoning_level: "medium",
    supported_reasoning_levels: [
      { effort: "low", description: "Fast" },
      { effort: "medium", description: "Balanced" },
      { effort: "high", description: "Thorough" },
    ],
    shell_type: "default", visibility: "list", supported_in_api: true,
    priority: 100, context_window: 272000, max_context_window: 272000,
    truncation_policy: { mode: "tokens", limit: 10000 },
    input_modalities: ["text", "image"],
    apply_patch_tool_type: "freeform", web_search_tool_type: "text",
    tool_mode: "default", supports_parallel_tool_calls: true,
    support_verbosity: true, default_verbosity: "medium",
    model_messages: { instructions_template: "You are a helpful assistant." },
    supports_image_detail_original: true,
  };
}

// The native template carries ~63 KB of `model_messages`, most of it rebuilt for
// every routed row. Only a handful of those keys mean anything for a model that
// is reached through a foreign provider:
//   approvals / permissions -- how Codex gates local tool use, which still runs
//     on the user's machine and must keep working
// The rest (confirmation_policies 24 KB, guardian_v2, token_budget, multi_agent,
// collaboration_modes, auto_review) describes OpenAI's own review/quotas and is
// dead weight for a routed row. Keeping it cost ~604 KB of catalog and 4 ms of
// cloning per build; dropping it takes the catalog to roughly a tenth.
//
// instructions_template / persistent_instructions are replaced, not copied: a
// routed model must not inherit the GPT identity text, which the WorkBuddy
// gateway rejects (error 11128).
const ROUTED_MESSAGE_KEYS = ["approvals", "permissions"];
const NEUTRAL_INSTRUCTIONS = "You are a helpful assistant.";

function slimModelMessages(template) {
  const source = template && typeof template === "object" ? template : {};
  const out = {};
  for (const key of ROUTED_MESSAGE_KEYS) {
    if (Object.hasOwn(source, key)) out[key] = source[key];
  }
  // A template must exist: a routed row without one falls back to the heavy
  // native default and re-introduces exactly the weight this drops.
  out.instructions_template = NEUTRAL_INSTRUCTIONS;
  out.persistent_instructions = "";
  return out;
}

function neutralClone(template, model, index) {
  const slug = `${MODEL_PREFIX}/${model.id}`;
  const row = JSON.parse(JSON.stringify(template));
  row.slug = slug;
  // The picker renders display_name only, so the pricing badge and any promo
  // must live there. Format mirrors dsh-connect-workbuddy:
  //   "<name> · x0.11"  with promo badges appended as "<name> · x0.11 · 限时免费".
  const displayName = model.name && model.name !== model.id ? model.name : model.id;
  const parts = [`WB · ${displayName}`];
  if (typeof model.creditMultiplier === "number") parts.push(`x${model.creditMultiplier.toFixed(2)}`);
  for (const badge of model.badges || []) parts.push(badge);
  row.display_name = parts.join(" · ");
  const detail = [`WorkBuddy subscription model ${model.id}`, `${model.contextWindow} ctx`];
  if (typeof model.creditMultiplier === "number") detail.push(`cost x${model.creditMultiplier.toFixed(2)} credits`);
  if (model.badges?.length) detail.push(`promo: ${model.badges.join(", ")}`);
  if (model.busyLevel) detail.push(`queue: ${busyLabel(model.busyLevel)}`);
  row.description = detail.join(" · ");
  row.context_window = model.contextWindow || 200000;
  row.max_context_window = model.contextWindow || 200000;
  row.visibility = "list";
  row.supported_in_api = true;
  // The template already carries the neutral identity (see buildCatalog), so
  // only the per-model overrides are needed here.
  row.model_messages = { ...row.model_messages };
  row.base_instructions = "You are a coding assistant. Follow the user's instructions and respect tool approval and sandbox boundaries.";
  row.use_responses_lite = false;
  row.supports_search_tool = false;
  row.supports_experimental_context = false;
  row.service_tiers = [];
  row.additional_speed_tiers = [];
  row.upgrade = null;
  row.availability_nux = null;
  const opt=descriptor(model);
  const levels=opt.efforts.filter(e=>e!=="auto");
  row.default_reasoning_level = levels.length ? opt.defaultEffort : "medium";
  row.supported_reasoning_levels = (levels.length ? levels : ["medium"]).map(effort=>({effort,description:effort}));
  row.supports_reasoning_effort_updates=levels.length>1;
  // code_mode_only mirrors what opencodex publishes for routed entries; keep
  // the native tool_mode when present so local exec/MCP tools stay available.
  if (row.tool_mode === "default") row.tool_mode = "default";
  row.priority = 200 + index;
  if (model.supportsImages === false) {
    row.input_modalities = (Array.isArray(row.input_modalities) ? row.input_modalities : ["text", "image"])
      .filter((m) => m !== "image");
    if (!row.input_modalities.includes("text")) row.input_modalities.push("text");
  }
  if (model.supportsToolCall === false) {
    row.tool_mode = "none";
    row.supports_parallel_tool_calls = false;
  }
  return row;
}

export function buildCatalog(models) {
  const native = loadNativeModels();
  const template = native ? native[0] : neutralTemplate();
  // Clone the already-slimmed messages, not the 63 KB native blob, so each row
  // copies a few hundred bytes instead of sixty kilobytes.
  const slim = slimModelMessages(template);
  const wbRows = models.map((m, i) => neutralClone({ ...template, model_messages: slim }, m, i));
  // Several ids share a product name on purpose: hy4free/hy4std are the free and
  // the credit-billed tier of Hy4; hy3/hy3-x likewise. They are distinct
  // offerings, NOT duplicates, so the name must stay. The price and promo are
  // already part of display_name, which keeps the rows distinguishable
  // ("WB · Hy4 · x0.00 · 限时免费" vs "WB · Hy4 · x0.29"). Only fall back to the
  // raw id if two rows would still be byte-identical.
  const seen = new Set();
  for (const r of wbRows) {
    if (!seen.has(r.display_name)) { seen.add(r.display_name); continue; }
    const id = r.slug.slice(r.slug.indexOf("/") + 1);
    r.display_name = `${r.display_name} · ${id}`;
    seen.add(r.display_name);
  }
  return { models: wbRows };
}
