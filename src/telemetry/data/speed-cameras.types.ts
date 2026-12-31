export interface SpeedCameraRecord {
  id: string;
  city: string;
  department: string;
  address: string;
  lat: number;
  lng: number;
  speedLimitKmh: number;
  direction: string;
  types: Array<"SPEED" | "RED_LIGHT" | "SOAT_RTM">;
  source: string;
}

/**
 * Curated dataset of officially authorized Colombian SAST ("Cámaras Salvavidas" / Fotodetección)
 * corridors sourced from ANSV (fotodeteccion.ansv.gov.co) and Secretaría Distrital de Movilidad
 * open data. Served at $0 external API cost and cached offline on Android for passive Cockpit alerts.
 */
export const SPEED_CAMERAS_VERSION = "2026.12.1";
export const SPEED_CAMERAS_SOURCE =
  "ANSV SAST Colombia (fotodeteccion.ansv.gov.co) & Secretarías de Movilidad";
