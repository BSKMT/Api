import type { Model } from "mongoose";
import type { GarageMotorcycleDocument } from "./schemas/garage-motorcycle.schema";
import type { NotificationsService } from "../notifications/notifications.service";

async function processMotorcycleDocumentAlerts(
  notificationsService: NotificationsService,
  moto: GarageMotorcycleDocument,
  now: number,
): Promise<number> {
  const thresholds = new Set([30, 15, 7, 1, 0]);
  const sentMap: Record<string, string> = { ...moto.lastAlertSentMap };
  const checks: Array<{ key: string; label: string; date: Date | null }> = [
    { key: "soat", label: "SOAT", date: moto.soatExpiryDate },
    {
      key: "rtm",
      label: "Revisión Técnico-Mecánica (RTM)",
      date: moto.rtmExpiryDate,
    },
    {
      key: "license",
      label: "Licencia de Conducción",
      date: moto.licenseExpiryDate,
    },
    {
      key: "allRisk",
      label: "Seguro Todo Riesgo",
      date: moto.allRiskExpiryDate,
    },
  ];

  let sentForMoto = 0;
  for (const item of checks) {
    if (!item.date) continue;
    const daysLeft = Math.ceil((item.date.getTime() - now) / 86_400_000);
    if (!thresholds.has(daysLeft)) continue;

    const expiryIso = item.date.toISOString().slice(0, 10);
    const dedupeKey = `${item.key}:${daysLeft}d`;
    if (sentMap[dedupeKey] === expiryIso) continue;

    const urgencyText =
      daysLeft === 0
        ? `vence HOY (${expiryIso})`
        : `vence en ${daysLeft} día(s) (${expiryIso})`;

    await notificationsService.create({
      userId: moto.userId,
      type: "garage_document_alert",
      title: `Alerta ${item.label} · ${moto.plate}`,
      message: `Tu ${item.label} para ${moto.brand} ${moto.modelLine} (${moto.plate}) ${urgencyText}. Renuévalo a tiempo para rodar sin comparendos.`,
      priority: daysLeft <= 7 ? "high" : "medium",
      relatedReference: String(moto._id),
      notifyCategory: "Garaje y Documentos",
      metadata: {
        motorcycleId: String(moto._id),
        plate: moto.plate,
        documentType: item.key,
        daysLeft,
        expiryDate: expiryIso,
      },
    });
    sentMap[dedupeKey] = expiryIso;
    sentForMoto += 1;
  }

  if (sentForMoto > 0) {
    moto.lastAlertSentMap = sentMap;
    await moto.save();
  }
  return sentForMoto;
}

/**
 * Daily $0-Verifik document expiry alert scanner triggered by Cloudflare Edge Cron.
 * Scans MongoDB Atlas dates only (30, 15, 7, 1, 0 days) and deduplicates per expiry date.
 */
export async function executeDispatchDocumentExpiryAlerts(
  motorcycleModel: Model<GarageMotorcycleDocument>,
  notificationsService?: NotificationsService,
): Promise<{
  scannedMotorcycles: number;
  alertsSent: number;
}> {
  if (!notificationsService) {
    return { scannedMotorcycles: 0, alertsSent: 0 };
  }
  const now = Date.now();
  const horizon = new Date(now + 31 * 86_400_000);
  const pastWindow = new Date(now - 2 * 86_400_000);

  const candidates = await motorcycleModel
    .find({
      $or: [
        { soatExpiryDate: { $gte: pastWindow, $lte: horizon } },
        { rtmExpiryDate: { $gte: pastWindow, $lte: horizon } },
        { licenseExpiryDate: { $gte: pastWindow, $lte: horizon } },
        { allRiskExpiryDate: { $gte: pastWindow, $lte: horizon } },
      ],
    })
    .limit(500);

  let alertsSent = 0;
  for (const moto of candidates) {
    alertsSent += await processMotorcycleDocumentAlerts(
      notificationsService,
      moto,
      now,
    );
  }

  return { scannedMotorcycles: candidates.length, alertsSent };
}
