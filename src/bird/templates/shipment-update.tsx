import * as React from "react";
import { Heading, Text, Button, Section } from "@react-email/components";
import { EmailLayout } from "./email-layout";
import { sanitizeUrlProtocol } from "../email.templates";

export interface ShipmentUpdateEmailProps {
  recipientName: string;
  shipmentCode: string;
  orderNumber?: string | null;
  status: string;
  headline: string;
  summary: string;
  carrierDisplayName?: string | null;
  trackingNumber?: string | null;
  trackingUrl?: string | null;
  location?: string | null;
  panelUrl: string;
}

const STATUS_LABELS: Record<string, string> = {
  ORDER_SYNCED: "Pedido confirmado",
  LABEL_CREATING: "Generando guía",
  LABEL_READY: "Guía generada",
  PICKUP_SCHEDULED: "Recolección programada",
  PICKED_UP: "Recolectado",
  IN_TRANSIT: "En tránsito",
  OUT_FOR_DELIVERY: "En reparto final",
  DELIVERED: "Entregado",
  EXCEPTION: "Novedad en entrega",
  RETURNED: "Devuelto",
  CANCELLED: "Cancelado",
};

function stripTrailingSlashes(value: string): string {
  let clean = value;
  while (clean.endsWith("/")) {
    clean = clean.slice(0, -1);
  }
  return clean;
}

export const ShipmentUpdateEmail: React.FC<ShipmentUpdateEmailProps> = ({
  recipientName,
  shipmentCode,
  orderNumber,
  status,
  headline,
  summary,
  carrierDisplayName,
  trackingNumber,
  trackingUrl,
  location,
  panelUrl,
}) => {
  const statusLabel = STATUS_LABELS[status] ?? status;
  const trackTarget = orderNumber || shipmentCode;
  const panelTrackUrl = sanitizeUrlProtocol(
    `${stripTrailingSlashes(panelUrl)}/tienda-bsk?tab=orders&track=${encodeURIComponent(trackTarget)}`,
  );
  const safeCarrierUrl = trackingUrl
    ? sanitizeUrlProtocol(trackingUrl)
    : undefined;

  return (
    <EmailLayout
      previewText={`${headline} — ${orderNumber || shipmentCode} · BSK Motorcycle Team`}
    >
      <Section style={{ textAlign: "left" }}>
        <div style={badgeStyle}>LOGÍSTICA BSK · {statusLabel}</div>
        <Heading style={headingStyle}>{headline}</Heading>
        <Text style={greetingStyle}>Hola {recipientName},</Text>
        <Text style={paragraphStyle}>{summary}</Text>

        <Section style={cardStyle}>
          <Text style={rowStyle}>
            <strong>Referencia:</strong> {orderNumber || shipmentCode}
          </Text>
          {carrierDisplayName ? (
            <Text style={rowStyle}>
              <strong>Transportadora:</strong> {carrierDisplayName}
            </Text>
          ) : null}
          {trackingNumber ? (
            <Text style={rowStyle}>
              <strong>Número de guía:</strong> {trackingNumber}
            </Text>
          ) : null}
          {location ? (
            <Text style={rowStyle}>
              <strong>Última ubicación:</strong> {location}
            </Text>
          ) : null}
        </Section>

        <Section style={{ textAlign: "center", margin: "24px 0 16px 0" }}>
          <Button href={panelTrackUrl} style={primaryButtonStyle}>
            RASTREAR MI ENVÍO EN TIEMPO REAL
          </Button>
        </Section>

        {safeCarrierUrl ? (
          <Section style={{ textAlign: "center", margin: "0 0 20px 0" }}>
            <Button href={safeCarrierUrl} style={secondaryButtonStyle}>
              Ver seguimiento en la transportadora
            </Button>
          </Section>
        ) : null}

        <Text style={mutedStyle}>
          Recibes este mensaje porque realizaste una compra o tienes un envío
          físico activo con BSK Motorcycle Team gestionado a través de nuestra
          plataforma logística centralizada.
        </Text>
      </Section>
    </EmailLayout>
  );
};

const badgeStyle: React.CSSProperties = {
  display: "inline-block",
  backgroundColor: "#fef2f2",
  color: "#dc2626",
  border: "1px solid #fecaca",
  fontSize: "11px",
  fontWeight: 700,
  letterSpacing: "0.08em",
  padding: "4px 10px",
  borderRadius: "9999px",
  marginBottom: "16px",
  textTransform: "uppercase",
};

const headingStyle: React.CSSProperties = {
  color: "#0f172a",
  fontSize: "22px",
  fontWeight: 800,
  lineHeight: "30px",
  margin: "0 0 12px 0",
};

const greetingStyle: React.CSSProperties = {
  color: "#0f172a",
  fontSize: "15px",
  fontWeight: 600,
  margin: "0 0 8px 0",
};

const paragraphStyle: React.CSSProperties = {
  color: "#334155",
  fontSize: "15px",
  lineHeight: "24px",
  margin: "0 0 20px 0",
};

const cardStyle: React.CSSProperties = {
  backgroundColor: "#f8fafc",
  border: "1px solid #e2e8f0",
  borderLeft: "4px solid #dc2626",
  borderRadius: "12px",
  padding: "16px 20px",
  margin: "0 0 20px 0",
};

const rowStyle: React.CSSProperties = {
  color: "#1e293b",
  fontSize: "14px",
  lineHeight: "22px",
  margin: "4px 0",
};

const primaryButtonStyle: React.CSSProperties = {
  backgroundColor: "#dc2626",
  borderRadius: "9999px",
  color: "#ffffff",
  fontSize: "13px",
  fontWeight: 700,
  letterSpacing: "0.06em",
  padding: "12px 28px",
  textDecoration: "none",
  display: "inline-block",
};

const secondaryButtonStyle: React.CSSProperties = {
  backgroundColor: "#0f172a",
  borderRadius: "9999px",
  color: "#ffffff",
  fontSize: "12px",
  fontWeight: 600,
  padding: "10px 22px",
  textDecoration: "none",
  display: "inline-block",
};

const mutedStyle: React.CSSProperties = {
  color: "#94a3b8",
  fontSize: "12px",
  lineHeight: "18px",
  margin: "12px 0 0 0",
};
