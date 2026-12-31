import { BOGOTA_TRUNK_SPEED_CAMERAS } from "./data/speed-cameras-bogota-trunk.data";
import { BOGOTA_URBAN_SPEED_CAMERAS } from "./data/speed-cameras-bogota-urban.data";
import { REGIONS_SPEED_CAMERAS } from "./data/speed-cameras-regions.data";
import type { SpeedCameraRecord } from "./data/speed-cameras.types";

export {
  SPEED_CAMERAS_SOURCE,
  SPEED_CAMERAS_VERSION,
} from "./data/speed-cameras.types";
export type { SpeedCameraRecord };

export const COLOMBIA_SPEED_CAMERAS: SpeedCameraRecord[] = [
  ...BOGOTA_TRUNK_SPEED_CAMERAS,
  ...BOGOTA_URBAN_SPEED_CAMERAS,
  ...REGIONS_SPEED_CAMERAS,
];
