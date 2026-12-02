export function maskAmount(_amount: number | string): string {
  return "***";
}

export function maskReference(ref: string): string {
  const clean = sanitizeForLog(ref ?? "");
  if (!clean || clean.length < 8) return "***";
  return `${clean.slice(0, 4)}...${clean.slice(-4)}`;
}

export function maskUserId(id: string): string {
  const clean = sanitizeForLog(id ?? "");
  if (!clean || clean.length < 8) return "***";
  return `${clean.slice(0, 4)}...${clean.slice(-4)}`;
}

export function maskEmail(email: string): string {
  const clean = sanitizeForLog(email ?? "");
  if (!clean.includes("@")) return "***";
  const [local, domain] = clean.split("@");
  if (local.length <= 2) return `***@${domain}`;
  return `${local.slice(0, 2)}***@${domain}`;
}

/** Enmascara un numero de telefono E.164 para logs: +57300***567 */
export function maskPhone(phone: string): string {
  const clean = sanitizeForLog(phone ?? "");
  if (!clean || clean.length < 6) return "***";
  return `${clean.slice(0, 5)}***${clean.slice(-3)}`;
}

/**
 * Enmascara un numero de documento de identidad para logs:
 * conserva solo los primeros 2 y ultimos 2 digitos.
 */
export function maskDocument(document: string): string {
  const clean = sanitizeForLog(document ?? "");
  if (!clean || clean.length < 6) return "***";
  return `${clean.slice(0, 2)}***${clean.slice(-2)}`;
}

/** M18: Strip ANSI escape sequences, C0/C1 control chars, and Unicode line separators to prevent log injection. */
export function sanitizeForLog(value: string): string {
  if (typeof value !== "string") return "";
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ")
      .slice(0, 200)
  );
}
