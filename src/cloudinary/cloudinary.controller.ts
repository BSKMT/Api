import "multer";
import {
  Controller,
  Post,
  Get,
  Delete,
  Body,
  Param,
  Query,
  UploadedFile,
  UseInterceptors,
  BadRequestException,
  ForbiddenException,
  HttpCode,
  HttpStatus,
  Optional,
  Req,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { Throttle } from "@nestjs/throttler";
import { CloudinaryService } from "./cloudinary.service";
import { Public } from "../common/decorators/public.decorator";
import {
  SecurityAuditService,
  AuditSeverity,
} from "../common/audit/security-audit.service";
import {
  UploadImageDto,
  UploadBase64Dto,
  GenerateSignatureDto,
  OptimizeUrlQueryDto,
} from "./dto/upload.dto";
import {
  sanitizeFolder,
  assertFolderAccess,
  assertPdfAllowedForFolder,
  assertDeleteAssetPermission,
  buildTagsAndMetadata,
  validateSignatureParams,
  fileUploadInterceptorOptions,
} from "./cloudinary.utils";
import type { AuthenticatedRequest } from "./cloudinary.utils";

@Controller("cloudinary")
@Throttle({ default: { ttl: 60000, limit: 15 } })
export class CloudinaryController {
  constructor(
    private readonly cloudinaryService: CloudinaryService,
    @Optional() private readonly securityAudit?: SecurityAuditService,
  ) {}

  @Public()
  @Get("config")
  getConfig() {
    return {
      status: "ok",
      config: {
        cloudName: this.cloudinaryService.getPublicConfig().cloudName,
      },
    };
  }

  @Post("upload")
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor("file", fileUploadInterceptorOptions))
  async uploadFile(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: UploadImageDto,
    @Req() req: AuthenticatedRequest,
  ) {
    if (!file) {
      throw new BadRequestException(
        'Archivo no proporcionado en el campo "file".',
      );
    }

    const folder = sanitizeFolder(body.folder);
    assertFolderAccess(folder, req.user);
    assertPdfAllowedForFolder(folder, file.mimetype, req.user);

    const { tags, metadata } = buildTagsAndMetadata(
      folder,
      body.tags,
      req.user?.userId,
    );

    const result = await this.cloudinaryService.uploadFile(file, {
      folder,
      tags,
      metadata,
    });

    return {
      success: true,
      ...result,
    };
  }

  @Post("upload-base64")
  @HttpCode(HttpStatus.OK)
  async uploadBase64(
    @Body() body: UploadBase64Dto,
    @Req() req: AuthenticatedRequest,
  ) {
    if (!body.image) {
      throw new BadRequestException('Campo "image" en base64 requerido.');
    }

    const folder = sanitizeFolder(body.folder);
    assertFolderAccess(folder, req.user);
    const mimeMatch = /^data:([^;]+);base64,/.exec(body.image);
    assertPdfAllowedForFolder(folder, mimeMatch?.[1], req.user);

    const { tags, metadata } = buildTagsAndMetadata(
      folder,
      body.tags,
      req.user?.userId,
    );

    const result = await this.cloudinaryService.uploadBase64(body.image, {
      folder,
      tags,
      metadata,
    });

    return {
      success: true,
      ...result,
    };
  }

  @Post("signature")
  @HttpCode(HttpStatus.OK)
  generateSignature(
    @Body() body: GenerateSignatureDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const rawParams = body.paramsToSign || {};
    const filteredParams = validateSignatureParams(rawParams, req.user);
    const signatureData = this.cloudinaryService.generateUploadSignature(
      filteredParams,
      req.user?.userId,
    );

    return {
      success: true,
      ...signatureData,
      folder: signatureData.folder ?? filteredParams.folder,
      overwrite: signatureData.overwrite ?? "false",
    };
  }

  @Public()
  @Get("optimize")
  getOptimizedUrl(@Query() query: OptimizeUrlQueryDto) {
    const optimizedUrl = this.cloudinaryService.getOptimizedUrl(query.url, {
      width: query.width,
      height: query.height,
      crop: query.crop || undefined,
      quality: query.quality || "auto",
      format: query.format || "auto",
    });

    if (!optimizedUrl) {
      throw new BadRequestException("URL de imagen inválida o no permitida.");
    }

    return {
      success: true,
      url: optimizedUrl,
    };
  }

  @Delete(["*publicId", ""])
  @HttpCode(HttpStatus.OK)
  async deleteAsset(
    @Param("publicId") publicIdParam: string | string[] | undefined,
    @Query("publicId") publicIdQuery: unknown,
    @Body("publicId") publicIdBody: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    let rawId: unknown;
    if (Array.isArray(publicIdParam)) {
      rawId = publicIdParam
        .filter(
          (seg): seg is string => typeof seg === "string" && seg.length > 0,
        )
        .join("/");
    } else if (typeof publicIdParam === "string" && publicIdParam.length > 0) {
      rawId = publicIdParam;
    } else if (typeof publicIdQuery === "string" && publicIdQuery.length > 0) {
      rawId = publicIdQuery;
    } else if (typeof publicIdBody === "string" && publicIdBody.length > 0) {
      rawId = publicIdBody;
    }

    const resolvedPublicId =
      typeof rawId === "string" ? rawId.trim().replace(/^\/+/, "") : "";

    if (!resolvedPublicId) {
      throw new BadRequestException(
        "El publicId del archivo a eliminar es requerido.",
      );
    }

    // M-08/F-15: Canonical strict publicId regex prevents path traversal, encoding bypasses, and cross-namespace deletes.
    if (
      !/^bskmt\/[a-zA-Z0-9/_-]{1,200}$/.test(resolvedPublicId) ||
      resolvedPublicId.includes("..") ||
      resolvedPublicId.includes("//")
    ) {
      throw new ForbiddenException(
        "Solo se permite eliminar recursos válidos ubicados dentro del prefijo 'bskmt/'.",
      );
    }

    // HIGH-02: Enforce module-scoped role/subrole/adminPermissions before deleting assets.
    assertDeleteAssetPermission(resolvedPublicId, req.user);

    const res = await this.cloudinaryService.deleteFile(resolvedPublicId);

    void this.securityAudit?.recordEvent({
      requestId:
        (req.headers?.["x-request-id"] as string | undefined) ||
        "cloudinary-delete",
      eventType: "CLOUDINARY_ASSET_DELETED",
      severity: AuditSeverity.WARN,
      clientIp: req.ip || "unknown",
      method: req.method || "DELETE",
      path: "/api/cloudinary",
      statusCode: HttpStatus.OK,
      userId: req.user?.userId,
      userAgent: req.headers?.["user-agent"] ?? null,
      details: {
        action: "cloudinary_delete_asset",
        publicId: resolvedPublicId,
        role: req.user?.role,
        subrol: req.user?.subrol ?? null,
        result: res.result,
      },
    });

    return {
      success: true,
      ...res,
    };
  }
}
