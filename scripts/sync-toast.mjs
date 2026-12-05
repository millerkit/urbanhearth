/**
 * sync-toast.mjs — Toast "Retail Products" menu → Sanity products
 *
 * Usage:
 *   node --env-file=.env.local scripts/sync-toast.mjs
 *
 * Or explicitly:
 *   TOAST_CLIENT_ID=xxx TOAST_CLIENT_SECRET=xxx TOAST_RESTAURANT_GUID=xxx \
 *   SANITY_PROJECT_ID=xxx SANITY_API_TOKEN=xxx node scripts/sync-toast.mjs
 *
 * The Sanity token must have Editor (write) access.
 * Products are matched by toastItemGuid and upserted — safe to re-run.
 * Products synced from Toast earlier that are no longer in the menu are deleted.
 * Fields managed in Sanity (longDescription, category, image) are never overwritten.
 * The one exception: a product with no photo in Sanity gets its Toast photo,
 * if Toast has one. A photo set in Studio is never replaced.
 *
 * All items from the SYNC_MENU_NAME menu are synced, preserving the group
 * structure so the storefront can display groups with their descriptions.
 */

import { config } from "dotenv";
import { createClient } from "@sanity/client";

config({ path: ".env.local" });

const TOAST_BASE_URL = "https://ws-api.toasttab.com";

// Name of the Toast menu to sync. Must match exactly.
const SYNC_MENU_NAME = "Retail Products";

// When the same item is listed in more than one group, it is shown in the
// first of these groups it appears in. Items not in any of these groups are
// shown in the first group they appear in (Toast menu order).
const PRIORITY_GROUPS = ["Holiday Collection"];

const TOAST_CLIENT_ID = process.env.TOAST_CLIENT_ID;
const TOAST_CLIENT_SECRET = process.env.TOAST_CLIENT_SECRET;
const TOAST_RESTAURANT_GUID = process.env.TOAST_RESTAURANT_GUID;
const SANITY_PROJECT_ID = process.env.SANITY_PROJECT_ID;
const SANITY_API_TOKEN = process.env.SANITY_API_TOKEN;
const SANITY_DATASET = process.env.SANITY_DATASET ?? "production";

for (const [key, val] of Object.entries({
  TOAST_CLIENT_ID,
  TOAST_CLIENT_SECRET,
  TOAST_RESTAURANT_GUID,
  SANITY_PROJECT_ID,
  SANITY_API_TOKEN,
})) {
  if (!val) {
    console.error(`Missing ${key}`);
    process.exit(1);
  }
}

// ── Sanity client ────────────────────────────────────────────────────────────

const sanity = createClient({
  projectId: SANITY_PROJECT_ID,
  dataset: SANITY_DATASET,
  token: SANITY_API_TOKEN,
  apiVersion: "2024-01-01",
  useCdn: false,
});

// ── Toast helpers ────────────────────────────────────────────────────────────

async function toastFetch(path, token) {
  const res = await fetch(`${TOAST_BASE_URL}${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      "Toast-Restaurant-External-ID": TOAST_RESTAURANT_GUID,
    },
  });
  if (!res.ok)
    throw new Error(`Toast API ${path} → ${res.status} ${res.statusText}`);
  return res.json();
}

async function getToastToken() {
  const res = await fetch(
    `${TOAST_BASE_URL}/authentication/v1/authentication/login`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        clientId: TOAST_CLIENT_ID,
        clientSecret: TOAST_CLIENT_SECRET,
        userAccessType: "TOAST_MACHINE_CLIENT",
      }),
    },
  );
  if (!res.ok)
    throw new Error(`Toast auth failed: ${res.status} ${res.statusText}`);
  const data = await res.json();
  return data.token.accessToken;
}

// ── Collect items from a group and its subgroups ──────────────────────────────

function collectGroupItems(group) {
  const items = (group.menuItems ?? [])
    .slice()
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  for (const subgroup of group.menuGroups ?? []) {
    items.push(...collectGroupItems(subgroup));
  }
  return items;
}

// ── Slug ─────────────────────────────────────────────────────────────────────

function slugify(str) {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

// ── Photos ──────────────────────────────────────────────────────────────────
// Copies a Toast item photo into Sanity. Returns an image field value, or
// null if Toast has no photo or it couldn't be fetched (the sync carries on).

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

async function uploadToastImage(item) {
  const url = typeof item.image === "string" ? item.image : null;
  if (!url) return null;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const type = res.headers.get("content-type") ?? "";
    if (!type.startsWith("image/")) throw new Error(`not an image (${type})`);
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > MAX_IMAGE_BYTES)
      throw new Error(`too large (${buffer.length} bytes)`);
    const ext = type.split("/")[1]?.split(";")[0] || "jpg";
    // Sanity dedupes assets by content, so re-uploading the same photo
    // reuses the existing asset.
    const asset = await sanity.assets.upload("image", buffer, {
      filename: `${slugify(item.name)}.${ext}`,
      contentType: type,
      source: { name: "toast", id: item.guid, url },
    });
    return {
      _type: "image",
      asset: { _type: "reference", _ref: asset._id },
    };
  } catch (err) {
    console.warn(
      `    Could not copy Toast photo for ${item.name}: ${err.message}`,
    );
    return null;
  }
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log("Authenticating with Toast...");
  const token = await getToastToken();

  console.log("Fetching menus...");
  const data = await toastFetch("/menus/v2/menus", token);
  const menus = data.menus ?? [];

  const menu = menus.find((m) => m.name === SYNC_MENU_NAME);
  if (!menu) {
    const names = menus.map((m) => `"${m.name}"`).join(", ");
    console.error(
      `Menu "${SYNC_MENU_NAME}" not found. Available menus: ${names}`,
    );
    process.exit(1);
  }

  console.log(
    `Found menu: "${menu.name}" (${(menu.menuGroups ?? []).length} groups)`,
  );

  // Modifier groups are included in the top-level response
  const modifierGroupRefs = data.modifierGroupReferences ?? [];
  const modifierGroupMap = Array.isArray(modifierGroupRefs)
    ? new Map(modifierGroupRefs.map((g) => [g.guid, g]))
    : new Map(Object.entries(modifierGroupRefs));

  // ── Collect all items grouped by their menu group ─────────────────────────

  const groups = menu.menuGroups ?? [];
  let totalItems = 0;
  const syncedGuids = new Set();
  let photosCopied = 0;

  // Decide which group "owns" each item that appears in several groups.
  const ownerGroupIndex = new Map(); // item guid → group index
  const ownerIsPriority = new Map(); // item guid → boolean
  groups.forEach((group, index) => {
    const isPriority = PRIORITY_GROUPS.includes(group.name);
    for (const item of collectGroupItems(group)) {
      if (!ownerGroupIndex.has(item.guid)) {
        ownerGroupIndex.set(item.guid, index);
        ownerIsPriority.set(item.guid, isPriority);
      } else if (isPriority && !ownerIsPriority.get(item.guid)) {
        ownerGroupIndex.set(item.guid, index);
        ownerIsPriority.set(item.guid, true);
      }
    }
  });

  for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
    const group = groups[groupIndex];
    const items = collectGroupItems(group);
    totalItems += items.length;

    console.log(
      `  Group ${groupIndex + 1}: "${group.name}" — ${items.length} item(s)`,
    );

    for (const item of items) {
      syncedGuids.add(item.guid);

      if (ownerGroupIndex.get(item.guid) !== groupIndex) {
        console.log(`    Skipped (shown in another group): ${item.name}`);
        continue;
      }

      const docId = `product-${item.guid}`;

      const modifierGroups = (item.modifierGroupReferences ?? [])
        .map((ref) => {
          const g = modifierGroupMap.get(ref.guid);
          if (!g) return null;
          return {
            _type: "modifierGroup",
            _key: g.guid,
            name: g.name,
            toastGuid: g.guid,
            minSelections: ref.minSelections ?? 0,
            maxSelections: ref.maxSelections ?? 1,
            modifiers: (g.modifiers ?? g.menuItemModifierOptions ?? []).map(
              (m) => ({
                _type: "modifier",
                _key: m.guid,
                name: m.name,
                price: m.price ?? 0,
                toastGuid: m.guid,
              }),
            ),
          };
        })
        .filter(Boolean);

      const existing = await sanity.fetch(
        `*[_type == "product" && toastItemGuid == $guid][0]{ _id, "hasImage": defined(image.asset) }`,
        { guid: item.guid },
      );

      // Fields synced from Toast on every run
      const toastFields = {
        name: item.name,
        price: item.price ?? 0,
        description: item.description ?? "",
        available: !item.isDeferred,
        toastItemGuid: item.guid,
        toastGroupGuid: group.guid,
        toastGroupName: group.name,
        toastGroupDescription: group.description ?? "",
        toastGroupIndex: groupIndex,
        toastSortOrder: item.sortOrder ?? 0,
        modifierGroups,
      };

      // Only fill in a missing photo; never replace one set in Studio.
      const image = existing?.hasImage ? null : await uploadToastImage(item);
      if (image) photosCopied++;
      const photoNote = image ? " (copied Toast photo)" : "";

      if (existing) {
        await sanity
          .patch(existing._id)
          .set(image ? { ...toastFields, image } : toastFields)
          .commit();
        console.log(`    Updated: ${item.name}${photoNote}`);
      } else {
        await sanity.create({
          _type: "product",
          _id: docId,
          slug: { _type: "slug", current: slugify(item.name) },
          ...toastFields,
          ...(image ? { image } : {}),
        });
        console.log(`    Created: ${item.name}${photoNote}`);
      }
    }
  }

  // ── Prune products that are no longer in the synced menu ──────────────────
  // Only documents that came from Toast (they have a toastItemGuid) are
  // considered, so products created by hand in Sanity are never touched.

  if (syncedGuids.size === 0) {
    console.warn(
      "\nNo items found in menu; skipping prune so we don't delete everything.",
    );
  } else {
    const stale = await sanity.fetch(
      `*[_type == "product" && defined(toastItemGuid) && !(toastItemGuid in $guids)]{ _id, name, toastGroupName }`,
      { guids: [...syncedGuids] },
    );

    for (const doc of stale) {
      const publishedId = doc._id.replace(/^drafts\./, "");
      try {
        // Delete both the published document and any draft of it
        await sanity
          .transaction()
          .delete(publishedId)
          .delete(`drafts.${publishedId}`)
          .commit();
        console.log(
          `    Removed (not in "${SYNC_MENU_NAME}"): ${doc.name} [${doc.toastGroupName}]`,
        );
      } catch (err) {
        console.warn(`    Could not remove ${doc.name}: ${err.message}`);
      }
    }
  }

  console.log(
    `\nDone. ${totalItems} item(s) across ${groups.length} group(s); ${photosCopied} photo(s) copied from Toast.`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
