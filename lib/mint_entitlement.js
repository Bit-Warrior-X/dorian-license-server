/**
 * Mint opaque dorian.v2 entitlement tokens (RS256).
 * Spec: DORIAN_V2_SPEC.md / PANEL_EDGE_LICENSE_INTEGRATION.md
 */
const crypto = require("crypto");

const ISSUER = "dorian";
const DEFAULT_KID = process.env.DORIAN_V2_KID || "platform-1";

function b64urlJSON(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8")
    .toString("base64")
    .replace(/=+$/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function b64url(buf) {
  return Buffer.from(buf)
    .toString("base64")
    .replace(/=+$/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

/**
 * @param {object} opts
 * @param {string} opts.privateKeyPem
 * @param {string} opts.typ - edge|node|sparta|athens|site
 * @param {object} opts.payload - type-specific claims; iss/iat/nbf/exp/jti in it are ignored (always set here)
 * @param {number} opts.expUnix - required period-end unix seconds
 * @param {string} [opts.kid]
 * @param {number} [opts.iatUnix]
 */
function mintEntitlementToken({ privateKeyPem, typ, payload, expUnix, kid, iatUnix }) {
  const now = Math.floor(Date.now() / 1000);
  const iat = Number.isFinite(iatUnix) ? iatUnix : now;
  const exp = Number(expUnix);
  if (!Number.isSafeInteger(exp) || exp <= 0) {
    throw new Error("expUnix is required");
  }
  const header = {
    alg: "RS256",
    typ: String(typ),
    kid: String(kid || DEFAULT_KID),
    v: 2,
  };
  // Type-specific claims first; the standard claims below always win so callers
  // cannot override iss/iat/nbf/exp/jti through payload.
  const body = {
    ...(payload || {}),
    iss: ISSUER,
    iat,
    nbf: iat,
    exp,
    jti: crypto.randomUUID(),
  };
  const signingInput = `${b64urlJSON(header)}.${b64urlJSON(body)}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const sig = signer.sign(privateKeyPem);
  return `dorian.v2.${signingInput}.${b64url(sig)}`;
}

function allowsForLicenseType(licenseType) {
  const lt = String(licenseType || "").toLowerCase();
  switch (lt) {
    case "l4":
      return { lt: "l4", allow_sparta: true, allow_athens: false, fid: 1 };
    case "l7":
      return { lt: "l7", allow_sparta: false, allow_athens: true, fid: 2 };
    case "trial":
      return { lt: "trial", allow_sparta: true, allow_athens: true, fid: 7 };
    case "unified":
    default:
      return { lt: "unified", allow_sparta: true, allow_athens: true, fid: 3 };
  }
}

/**
 * Mint edge + node + optional sparta/athens tokens for a host.
 * @returns {{ format: string, edge: string, components: object }}
 */
function mintEdgeBundle({ privateKeyPem, machineId, licenseType, expUnix, kid }) {
  const mid = String(machineId || "").trim();
  if (!mid) throw new Error("machineId is required");
  const flags = allowsForLicenseType(licenseType);
  const common = { mid, lt: flags.lt, fid: flags.fid, allow_sparta: flags.allow_sparta, allow_athens: flags.allow_athens };
  const edge = mintEntitlementToken({
    privateKeyPem,
    typ: "edge",
    expUnix,
    kid,
    payload: common,
  });
  const node = mintEntitlementToken({
    privateKeyPem,
    typ: "node",
    expUnix,
    kid,
    payload: common,
  });
  const components = { node };
  if (flags.allow_sparta) {
    components.sparta = mintEntitlementToken({
      privateKeyPem,
      typ: "sparta",
      expUnix,
      kid,
      payload: { mid },
    });
  }
  if (flags.allow_athens) {
    components.athens = mintEntitlementToken({
      privateKeyPem,
      typ: "athens",
      expUnix,
      kid,
      payload: { mid },
    });
  }
  return { format: "dorian.v2", edge, components };
}

function mintSiteToken({ privateKeyPem, machineId, siteId, licenseKind, expUnix, kid }) {
  const sid = typeof siteId === "string" && /^[0-9]+$/.test(siteId.trim()) ? Number(siteId.trim()) : siteId;
  if (!Number.isSafeInteger(sid) || sid <= 0) throw new Error("siteId must be a positive integer");
  const lk = String(licenseKind || "SITE_OWN").toUpperCase();
  if (lk !== "SITE_OWN" && lk !== "SITE_PLATFORM") {
    throw new Error("licenseKind must be SITE_OWN or SITE_PLATFORM");
  }
  const payload = { sid, lk };
  if (lk === "SITE_OWN") {
    const mid = String(machineId || "").trim();
    if (!mid) throw new Error("machineId is required for SITE_OWN");
    payload.mid = mid;
  } else if (String(machineId || "").trim()) {
    // Optional mid on platform sites when known.
    payload.mid = String(machineId).trim();
  }
  return mintEntitlementToken({
    privateKeyPem,
    typ: "site",
    expUnix,
    kid,
    payload,
  });
}

/**
 * Unix seconds for a license row's expire_date (Date from mysql2, or an ISO/date string).
 * Throws when it is missing or unparseable: never invent an expiry.
 */
function expUnixFromExpireDate(expireDate) {
  if (expireDate == null || expireDate === "") {
    throw new Error("license expire_date is missing; refusing to mint without an expiry");
  }
  const ms = expireDate instanceof Date ? expireDate.getTime() : Date.parse(String(expireDate));
  if (!Number.isFinite(ms)) {
    throw new Error(`license expire_date is not a valid date: ${String(expireDate)}`);
  }
  return Math.floor(ms / 1000);
}

module.exports = {
  mintEntitlementToken,
  mintEdgeBundle,
  mintSiteToken,
  allowsForLicenseType,
  expUnixFromExpireDate,
  DEFAULT_KID,
};
