import { IsNotEmpty, IsString, IsOptional, MaxLength } from "class-validator";

export class AddWishlistDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  productSlug!: string;

  @IsString()
  @IsOptional()
  @MaxLength(200)
  productName?: string;
}
