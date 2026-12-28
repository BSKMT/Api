import { IsString, IsIn, Matches, MaxLength } from "class-validator";

export class RegisterEventDto {
  @IsString()
  @Matches(/^[a-z0-9-]+$/, {
    message: "eventSlug contiene caracteres no válidos",
  })
  @MaxLength(200)
  eventSlug!: string;

  @IsString()
  @IsIn(["managed"], {
    message:
      "La modalidad autogestionada no está disponible; solo se permite inscripción gestionada.",
  })
  registrationType!: string;

  @IsString()
  @IsIn(["solo", "with-companion"])
  attendanceMode!: string;
}
