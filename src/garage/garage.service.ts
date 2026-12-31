import {
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import {
  GarageMotorcycle,
  GarageMotorcycleDocument,
} from "./schemas/garage-motorcycle.schema";
import {
  MaintenanceLog,
  MaintenanceLogDocument,
} from "./schemas/maintenance-log.schema";
import {
  OdometerLog,
  OdometerLogDocument,
} from "./schemas/odometer-log.schema";
import {
  AlliedWorkshop,
  AlliedWorkshopDocument,
} from "./schemas/allied-workshop.schema";
import { FuelLog, FuelLogDocument } from "./schemas/fuel-log.schema";
import {
  EventRegistration,
  EventRegistrationDocument,
} from "../events/schemas/event-registration.schema";
import { Event, EventDocument } from "../events/schemas/event.schema";
import { Order, OrderDocument } from "../shop/schemas/order.schema";
import { UsersService } from "../users/users.service";
import { NotificationsService } from "../notifications/notifications.service";
import { VerifikService } from "../verifik/verifik.service";
import { KvCacheService } from "../kv/kv-cache.service";
import { SecurityAuditService } from "../common/audit/security-audit.service";
import { isActiveLegendMember } from "../common/utils/membership-access.util";
import { CreateMotorcycleDto } from "./dto/create-motorcycle.dto";
import { UpdateMotorcycleDto } from "./dto/update-motorcycle.dto";
import { UpdateOdometerDto } from "./dto/update-odometer.dto";
import { CreateMaintenanceDto } from "./dto/create-maintenance.dto";
import { AlliedServiceOrderDto } from "./dto/allied-service-order.dto";
import { VerifyRuntDto } from "./dto/verify-runt.dto";
import { CreateFuelLogDto, TripCheckDto } from "./dto/fuel-log.dto";
import * as ops from "./garage-service.ops";

@Injectable()
export class GarageService {
  private readonly logger = new Logger(GarageService.name);
  private readonly runtThrottleState = ops.createRuntThrottleState();

  constructor(
    @InjectModel(GarageMotorcycle.name)
    private readonly motorcycleModel: Model<GarageMotorcycleDocument>,
    @InjectModel(MaintenanceLog.name)
    private readonly maintenanceModel: Model<MaintenanceLogDocument>,
    @InjectModel(OdometerLog.name)
    private readonly odometerModel: Model<OdometerLogDocument>,
    @InjectModel(EventRegistration.name)
    private readonly eventRegistrationModel: Model<EventRegistrationDocument>,
    @InjectModel(Event.name)
    private readonly eventModel: Model<EventDocument>,
    @InjectModel(Order.name)
    private readonly orderModel: Model<OrderDocument>,
    @InjectModel(AlliedWorkshop.name)
    private readonly alliedWorkshopModel: Model<AlliedWorkshopDocument>,
    private readonly usersService: UsersService,
    private readonly verifikService: VerifikService,
    private readonly kvCache: KvCacheService,
    @Optional()
    private readonly securityAuditService?: SecurityAuditService,
    @Optional()
    @InjectModel(FuelLog.name)
    private readonly fuelLogModel?: Model<FuelLogDocument>,
    @Optional()
    private readonly notificationsService?: NotificationsService,
  ) {}

  private getModels() {
    return {
      motorcycleModel: this.motorcycleModel,
      maintenanceModel: this.maintenanceModel,
      odometerModel: this.odometerModel,
      eventRegistrationModel: this.eventRegistrationModel,
      eventModel: this.eventModel,
      orderModel: this.orderModel,
      alliedWorkshopModel: this.alliedWorkshopModel,
      fuelLogModel: this.fuelLogModel,
    };
  }

  private getVerifikDeps() {
    return {
      motorcycleModel: this.motorcycleModel,
      usersService: this.usersService,
      verifikService: this.verifikService,
      throttle: {
        kvCache: this.kvCache,
        logger: this.logger,
        securityAuditService: this.securityAuditService,
        state: this.runtThrottleState,
      },
    };
  }

  async getDashboard(userId: string, targetMotorcycleId?: string) {
    return ops.executeGetDashboard(
      this.getModels(),
      this.usersService,
      userId,
      targetMotorcycleId,
    );
  }

  async createMotorcycle(userId: string, dto: CreateMotorcycleDto) {
    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new NotFoundException("Usuario no encontrado");
    }
    return ops.executeCreateMotorcycle(
      this.motorcycleModel,
      this.odometerModel,
      userId,
      dto,
      isActiveLegendMember(user),
      this.logger,
    );
  }

  async updateMotorcycle(
    userId: string,
    motorcycleId: string,
    dto: UpdateMotorcycleDto,
  ) {
    return ops.executeUpdateMotorcycle(
      this.motorcycleModel,
      this.odometerModel,
      userId,
      motorcycleId,
      dto,
    );
  }

  async deleteMotorcycle(userId: string, motorcycleId: string) {
    return ops.executeDeleteMotorcycle(this.getModels(), userId, motorcycleId);
  }

  async updateOdometer(
    userId: string,
    motorcycleId: string,
    dto: UpdateOdometerDto,
  ) {
    return ops.executeUpdateOdometer(
      this.motorcycleModel,
      this.odometerModel,
      userId,
      motorcycleId,
      dto,
    );
  }

  async createMaintenance(
    userId: string,
    motorcycleId: string,
    dto: CreateMaintenanceDto,
  ) {
    return ops.executeCreateMaintenance(
      this.motorcycleModel,
      this.maintenanceModel,
      userId,
      motorcycleId,
      dto,
    );
  }

  async recordAlliedServiceOrder(
    dto: AlliedServiceOrderDto,
    authenticatedWorkshopName?: string,
    auditContext?: ops.AlliedOrderAuditContext,
  ) {
    return ops.executeRecordAlliedServiceOrder(
      {
        motorcycleModel: this.motorcycleModel,
        maintenanceModel: this.maintenanceModel,
        odometerModel: this.odometerModel,
        logger: this.logger,
        securityAudit: this.securityAuditService,
      },
      dto,
      { authenticatedWorkshopName, auditContext },
    );
  }

  async getAlliedWorkshops() {
    return ops.executeGetAlliedWorkshops(this.alliedWorkshopModel);
  }

  async verifyMotorcycleWithRunt(
    userId: string,
    motorcycleId: string,
    dto?: VerifyRuntDto,
  ) {
    return ops.executeVerifyMotorcycleRuntFlow(
      this.getVerifikDeps(),
      userId,
      motorcycleId,
      dto,
    );
  }

  async lookupVehicleByPlate(
    userId: string,
    plate: string,
    ownerDoc?: { documentType?: string; documentNumber?: string },
  ) {
    return ops.executeLookupVehicleByPlate(
      this.getVerifikDeps(),
      userId,
      plate,
      ownerDoc,
    );
  }

  async getMotorcycleDiagnostic(userId: string, motorcycleId: string) {
    return ops.executeGetMotorcycleDiagnostic(
      this.getVerifikDeps(),
      userId,
      motorcycleId,
    );
  }

  async syncMotorcycleWithVerifik(
    userId: string,
    motorcycleId: string,
    dto?: VerifyRuntDto,
  ) {
    return ops.executeSyncMotorcycleVerifikFlow(
      this.getVerifikDeps(),
      userId,
      motorcycleId,
      dto,
    );
  }

  async checkMotorcycleSimit(userId: string, motorcycleId: string) {
    return ops.executeCheckMotorcycleSimit(
      this.getVerifikDeps(),
      userId,
      motorcycleId,
    );
  }

  async createFuelLog(
    userId: string,
    motorcycleId: string,
    dto: CreateFuelLogDto,
  ) {
    return ops.executeCreateFuelLog(
      this.getModels(),
      userId,
      motorcycleId,
      dto,
    );
  }

  async listFuelLogs(userId: string, motorcycleId: string) {
    return ops.executeListFuelLogs(this.getModels(), userId, motorcycleId);
  }

  async deleteFuelLog(userId: string, motorcycleId: string, fuelLogId: string) {
    return ops.executeDeleteFuelLog(
      this.fuelLogModel,
      userId,
      motorcycleId,
      fuelLogId,
    );
  }

  getPicoYPlacaCatalog() {
    return { departments: ops.listPicoYPlacaDepartments() };
  }

  async evaluatePicoYPlacaForUser(
    userId: string,
    params: {
      motorcycleId?: string;
      plate?: string;
      municipality?: string;
      department?: string;
    },
  ) {
    return ops.executeEvaluatePicoYPlacaForUser(
      this.motorcycleModel,
      userId,
      params,
    );
  }

  async runTripCheck(userId: string, motorcycleId: string, dto: TripCheckDto) {
    return ops.executeRunTripCheck(this.getModels(), userId, motorcycleId, dto);
  }

  async dispatchDocumentExpiryAlerts() {
    return ops.executeDispatchDocumentExpiryAlerts(
      this.motorcycleModel,
      this.notificationsService,
    );
  }

  async syncMotorcycleFromProfile(userId: string) {
    return ops.executeSyncMotorcycleFromProfile(
      this.motorcycleModel,
      this.usersService,
      userId,
    );
  }

  async verifyAndSyncProfileMotorcycle(
    userId: string,
    dto: { plate: string; documentNumber?: string; documentType?: string },
  ) {
    return ops.executeVerifyAndSyncProfileMotorcycle(
      this.getVerifikDeps(),
      userId,
      dto,
    );
  }
}
