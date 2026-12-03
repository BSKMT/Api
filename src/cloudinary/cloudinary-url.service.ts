import {
  Injectable,
  Inject,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { UploadApiResponse, v2 as CloudinaryType } from "cloudinary";
import { CLOUDINARY } from "./cloudinary.constants";
import { sanitizeClientTags, sanitizeFolder } from "./cloudinary.utils";
import type {
  CloudinaryUploadResult,
  UploadOptions,
  OptimizedUrlOptions,
  UploadSignatureResult,
  PublicConfigResult,
} from "./cloudinary.types";

const SIGNED_ALLOWED_FORMATS = "jpg,jpeg,png,webp,avif,gif";
const SAFE_USER_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const STRICT_PUBLIC_ID_PATTERN = /^bskmt\/[a-zA-Z0-9/_-]{1,200}$/;

export function mapCloudinaryUploadResponse(
  result: UploadApiResponse,
): CloudinaryUploadResult {
  return {
    publicId: result.public_id,
    url: result.url,
    secureUrl: result.secure_url,
    format: result.format,
    width: result.width,
    height: result.height,
    bytes: result.bytes,
    resourceType: result.resource_type,
  };
}

export function buildCloudinaryUploadOptions(
  options: UploadOptions,
): Record<string, unknown> {
  const folderName = options.folder
    ? `bskmt/${options.folder}`
    : "bskmt/general";
  const entries: string[] = [];
  if (options.folder) entries.push(`bsk_module=${options.folder}`);
  if (options.metadata) {
    for (const [k, v] of Object.entries(options.metadata)) {
      if (v) entries.push(`${k}=${v}`);
    }
  }
  const metadataString = entries.length > 0 ? entries.join("|") : undefined;
  return {
    folder: folderName,
    public_id: options.publicId,
    tags: options.tags || ["bskmt"],
    resource_type: options.resourceType || "auto",
    sanitize: true,
    transformation: options.transformation || [
      { quality: "auto", fetch_format: "auto" },
    ],
    ...(metadataString ? { metadata: metadataString } : {}),
    ...(options.context ? { context: options.context } : {}),
  };
}

@Injectable()
export class CloudinaryUrlService {
  constructor(
    @Inject(CLOUDINARY) private readonly cloudinary: typeof CloudinaryType,
    private readonly configService: ConfigService,
  ) {}

  generateUploadSignature(
    paramsToSign: Record<string, unknown> = {},
    userId?: string,
  ): UploadSignatureResult {
    const apiSecret =
      this.configService.get<string>("CLOUDINARY_API_SECRET") ||
      this.cloudinary.config().api_secret;
    const apiKey =
      this.configService.get<string>("CLOUDINARY_API_KEY") ||
      this.cloudinary.config().api_key;
    const cloudName =
      this.configService.get<string>("CLOUDINARY_CLOUD_NAME") ||
      this.cloudinary.config().cloud_name;

    if (!apiSecret || !apiKey || !cloudName) {
      throw new ServiceUnavailableException(
        "Credenciales de Cloudinary incompletas.",
      );
    }

    const folderCategory = sanitizeFolder(
      typeof paramsToSign.folder === "string" ? paramsToSign.folder : undefined,
    );
    const folder = `bskmt/${folderCategory}`;

    const cleanTags = sanitizeClientTags(
      typeof paramsToSign.tags === "string" || Array.isArray(paramsToSign.tags)
        ? (paramsToSign.tags as string | string[])
        : undefined,
    );
    if (cleanTags.length === 0) {
      cleanTags.push("bskmt");
    }

    const safeUserId =
      typeof userId === "string" && SAFE_USER_ID_PATTERN.test(userId.trim())
        ? userId.trim()
        : undefined;
    if (safeUserId) {
      cleanTags.push(`user_${safeUserId}`);
    }

    const tags = cleanTags.join(",");
    const context = safeUserId
      ? `bsk_module=${folderCategory}|bsk_user_id=${safeUserId}`
      : `bsk_module=${folderCategory}`;

    const safeParams: Record<string, string> = {
      folder,
      allowed_formats: SIGNED_ALLOWED_FORMATS,
      overwrite: "false",
      unique_filename: "true",
      tags,
      context,
    };

    if (
      typeof paramsToSign.public_id === "string" &&
      /^[a-zA-Z0-9_-]{1,100}$/.test(paramsToSign.public_id)
    ) {
      safeParams.public_id = paramsToSign.public_id;
    }

    const configuredPreset = this.configService
      .get<string>("CLOUDINARY_UPLOAD_PRESET")
      ?.trim();
    if (configuredPreset) {
      safeParams.upload_preset = configuredPreset;
    }

    const timestamp = Math.round(Date.now() / 1000);
    const signature = this.cloudinary.utils.api_sign_request(
      { ...safeParams, timestamp },
      apiSecret,
    );

    return {
      signature,
      timestamp,
      apiKey,
      cloudName,
      folder,
      overwrite: safeParams.overwrite,
      allowed_formats: safeParams.allowed_formats,
      unique_filename: safeParams.unique_filename,
      tags: safeParams.tags,
      context: safeParams.context,
      ...(safeParams.upload_preset
        ? { upload_preset: safeParams.upload_preset }
        : {}),
    };
  }

  private extractPublicIdFromUrl(trimmed: string): string | null {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }

    const isAllowedHost =
      parsed.hostname === "res.cloudinary.com" ||
      parsed.hostname.endsWith(".cloudinary.com");
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      !isAllowedHost
    ) {
      return null;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }

    const configuredCloudName = (
      this.configService.get<string>("CLOUDINARY_CLOUD_NAME") ||
      this.cloudinary.config().cloud_name ||
      ""
    ).trim();
    if (
      configuredCloudName &&
      !decodedPath.startsWith(`/${configuredCloudName}/image/upload/`)
    ) {
      return null;
    }

    const uploadMatch =
      /^\/[a-zA-Z0-9_-]+\/image\/upload\/(?:[^/]+\/)*?(?:v\d+\/)?(bskmt\/[a-zA-Z0-9/_-]{1,200})(?:\.[a-zA-Z0-9]{1,8})?$/.exec(
        decodedPath,
      );
    return uploadMatch ? uploadMatch[1] : null;
  }

  getOptimizedUrl(
    publicIdOrUrl: string,
    options?: OptimizedUrlOptions,
  ): string {
    if (typeof publicIdOrUrl !== "string") return "";
    const trimmed = publicIdOrUrl.trim();
    if (!trimmed) return "";

    // Case-insensitive scheme check rejects HTTP://, javascript:, data:, etc.
    const publicId = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
      ? this.extractPublicIdFromUrl(trimmed)
      : trimmed.replace(/^\/+/, "").replace(/\.[a-zA-Z0-9]{1,8}$/, "");

    if (
      !publicId ||
      !STRICT_PUBLIC_ID_PATTERN.test(publicId) ||
      publicId.includes("..") ||
      publicId.includes("//")
    ) {
      return "";
    }

    const transformation: Record<string, unknown> = {
      fetch_format: options?.format || "auto",
      quality: options?.quality || "auto",
    };

    if (options?.width) transformation.width = options.width;
    if (options?.height) transformation.height = options.height;
    if (options?.crop) transformation.crop = options.crop;
    if (options?.gravity) transformation.gravity = options.gravity;

    return this.cloudinary.url(publicId, {
      secure: true,
      transformation: [transformation],
    });
  }

  getPublicConfig(): PublicConfigResult {
    const cloudName =
      this.configService.get<string>("CLOUDINARY_CLOUD_NAME") ||
      this.cloudinary.config().cloud_name ||
      "";
    const uploadPreset =
      this.configService.get<string>("CLOUDINARY_UPLOAD_PRESET") || "";

    return {
      cloudName,
      uploadPreset,
    };
  }
}
