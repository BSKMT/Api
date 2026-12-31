import { IsString, MinLength, MaxLength, Matches } from "class-validator";
import { Transform } from "class-transformer";

export class DispatchOrderDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === "string" ? value.trim() : value,
  )
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  @Matches(/^[A-Za-z0-9._\-\s/#]{2,100}$/, {
    message: "El número de guía contiene caracteres inválidos",
  })
  trackingNumber!: string;
}
