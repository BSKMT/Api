import { BadRequestException } from "@nestjs/common";
import { parseCheckInInput } from "../../events/events-checkin.helpers";

export function buildCheckInFilter(
  codeOrQr: string,
  expectedType: "EVENT" | "COURSE",
): Record<string, unknown> {
  if (!codeOrQr || typeof codeOrQr !== "string") {
    throw new BadRequestException("Código o lectura de QR requerida.");
  }

  const parsed = parseCheckInInput(codeOrQr);
  if (!parsed.signatureValid || !parsed.checkInCode) {
    throw new BadRequestException(
      parsed.source === "qr"
        ? "Firma del código QR inválida o alterada."
        : "Formato de código de check-in no válido.",
    );
  }

  if (parsed.ticketType && parsed.ticketType !== expectedType) {
    throw new BadRequestException(
      expectedType === "EVENT"
        ? "Este código corresponde a un curso, no a un evento."
        : "Este código corresponde a un evento, no a un curso.",
    );
  }

  // AUD-H04: Signed QR binds _id + checkInCode + slug + userId together;
  // manual input matches strictly on checkInCode and NEVER on standalone _id.
  if (parsed.source === "qr") {
    const slugField = expectedType === "EVENT" ? "eventSlug" : "courseSlug";
    return {
      _id: parsed.registrationId,
      checkInCode: parsed.checkInCode,
      [slugField]: parsed.slug,
      userId: parsed.userId,
    };
  }

  return { checkInCode: parsed.checkInCode };
}

export function buildCheckInOrClauses(
  codeOrQr: string,
  expectedType?: "EVENT" | "COURSE",
): Record<string, unknown>[] {
  if (expectedType) {
    return [buildCheckInFilter(codeOrQr, expectedType)];
  }
  if (!codeOrQr || typeof codeOrQr !== "string") {
    throw new BadRequestException("Código o lectura de QR requerida.");
  }
  const parsed = parseCheckInInput(codeOrQr);
  if (!parsed.signatureValid || !parsed.checkInCode || !parsed.ticketType) {
    throw new BadRequestException("Formato de código o firma de QR no válido.");
  }
  return [buildCheckInFilter(codeOrQr, parsed.ticketType)];
}

export function deriveGestionAttendee(
  u: Record<string, unknown> | null | undefined,
  fallback = "Asistente",
): { name: string; email?: string; phone: string } {
  const rawProfile = u?.profile as
    Record<string, Record<string, string>> | undefined;
  const personal = rawProfile?.["datos-personales"];
  const contact = rawProfile?.["contacto"];
  const primerNombre =
    typeof personal?.primerNombre === "string" ? personal.primerNombre : "";
  const primerApellido =
    typeof personal?.primerApellido === "string" ? personal.primerApellido : "";
  const fullName = `${primerNombre} ${primerApellido}`.trim();
  const name = fullName || (u?.email as string) || fallback;
  const phone =
    typeof contact?.celular === "string" ? contact.celular : "No registrado";

  return {
    name,
    email: u?.email as string | undefined,
    phone,
  };
}

export function getGestionActorName(user: {
  contractorInfo?: { nombres: string; apellidos: string } | null;
  email?: string;
  userId: string;
}): string {
  if (user.contractorInfo) {
    return `${user.contractorInfo.nombres} ${user.contractorInfo.apellidos}`;
  }
  return user.email || user.userId;
}
