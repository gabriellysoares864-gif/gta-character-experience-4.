import { getStore } from "@netlify/blobs";

const JSON_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: JSON_HEADERS
  });
}

export default async (req) => {
  if (req.method !== "GET") {
    return json({ error: "Method not allowed" }, 405);
  }

  const token = new URL(req.url).searchParams.get("token") || "";
  if (!/^[a-f0-9]{32}$/i.test(token)) {
    return json({ error: "Invalid photo reference" }, 400);
  }

  try {
    const store = getStore("gta-photo-references");
    const entry = await store.getWithMetadata("photo:" + token, {
      type: "blob",
      consistency: "strong"
    });

    if (!entry?.data) {
      return json({ error: "Photo reference not found" }, 404);
    }

    const expiresAt = Number(entry.metadata?.expiresAt || 0);
    if (!expiresAt || expiresAt <= Date.now()) {
      await store.delete("photo:" + token);
      return json({ error: "Photo reference expired" }, 410);
    }

    const contentType = String(entry.metadata?.contentType || "application/octet-stream").toLowerCase();
    const allowed = new Set(["image/jpeg", "image/png", "image/webp"]);
    if (!allowed.has(contentType)) {
      return json({ error: "Unsupported photo type" }, 415);
    }

    return new Response(entry.data, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(entry.data.size),
        "Cache-Control": "private, no-store, max-age=0",
        "Content-Disposition": "inline; filename=reference",
        "X-Content-Type-Options": "nosniff"
      }
    });
  } catch (error) {
    console.error("[PHOTO REFERENCE] Failed to serve photo", {
      message: error?.message || "Unknown error"
    });
    return json({ error: "Unable to retrieve photo reference" }, 500);
  }
};
