// Asset names the engine asks resolveAsset() for, and the placeholder used where a brand
// image is not configured yet.
//
// Engine assets are named relative to this directory: "fonts/<file>.woff2" ships here (Inter and
// JetBrains Mono: SIL OFL 1.1; Ubuntu and Ubuntu Mono: Ubuntu Font Licence 1.0; from @fontsource
// 5.3.0). "brands/<brand>/<file>" names a brand image that is not in this repository: the alexey
// avatar is a photo and will be served from S3 (promotion-media/brands/).
// Any other name is an image field from the visual's JSON (photo, image, host.photo).

// A neutral head-and-shoulders silhouette, for tests and for a brand image not configured yet.
export const PLACEHOLDER_IMAGE = "data:image/svg+xml;base64,"
  + "PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMDAgMTAwIj48cmVjdCB3aWR0aD0iMTAwIiBoZWlnaHQ9IjEwMCIgZmls"
  + "bD0iI2JiYiIvPjxjaXJjbGUgY3g9IjUwIiBjeT0iMzgiIHI9IjE4IiBmaWxsPSIjZWVlIi8+PHBhdGggZD0iTTE2IDk2YzQtMjAgMTgtMzAgMzQtMzBzMzAgMTAgMzQg"
  + "MzB6IiBmaWxsPSIjZWVlIi8+PC9zdmc+";

export const isEngineAsset = (name) => /^fonts\/[\w.-]+\.woff2$/.test(name);
export const isBrandAsset = (name) => /^brands\/[\w-]+\/[\w.-]+$/.test(name);

// Every image field a visual's JSON can hold, in any input shape.
function imageFields(data) {
  const out = [];
  const walk = (value, key) => {
    if (typeof value === "string" && (key === "photo" || key === "image")) out.push(value);
    else if (Array.isArray(value)) value.forEach((x) => walk(x));
    else if (value && typeof value === "object") Object.entries(value).forEach(([k, x]) => walk(x, k));
  };
  walk(data);
  return out;
}

// The asset names building this visual will resolve: fonts, the brand image, and image fields.
// Callers that need data: URIs (the server, the export) fetch these first.
export function visualAssetNames(data, brand) {
  const names = Object.values(brand.fonts).map((font) => font.file);
  if (brand.author.imageMode !== "mask") names.push(brand.author.image);
  names.push(...imageFields(data));
  return [...new Set(names.filter(Boolean))];
}

// Data: URIs from bytes, for resolvers that read files (Node) or fetch them (browser).
export function dataUri(bytes, name) {
  const type = /\.woff2$/.test(name) ? "font/woff2"
    : /\.svg$/.test(name) ? "image/svg+xml"
      : /\.png$/.test(name) ? "image/png"
        : /\.webp$/.test(name) ? "image/webp"
          : "image/jpeg";
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${type};base64,${btoa(binary)}`;
}
