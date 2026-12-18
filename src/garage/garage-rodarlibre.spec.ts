import {
  computeFuelAndTcoAnalytics,
  computeSixPillarBikeHealth,
  resolveFuelAmounts,
} from "./garage-fuel.helpers";
import {
  buildCachedFullDiagnosticFromMoto,
  evaluateFullVerifikCooldown,
  evaluateSimitCooldown,
} from "./verifik-cooldown.helpers";
import {
  evaluatePicoYPlacaForCity,
  getColombiaHolidaysSet,
  listPicoYPlacaDepartments,
} from "./pico-y-placa-colombia.helpers";
import { evaluateTripReadiness } from "./garage-trip-check.helpers";

describe("Colombian Fuel Analytics, Verifik Cooldown, Pico y Placa & Trip Check", () => {
  it("resolves 3-way fuel triangle from any 2 values", () => {
    expect(
      resolveFuelAmounts({ totalCostCop: 32000, pricePerGallonCop: 16000 }),
    ).toEqual({
      gallons: 2,
      pricePerGallonCop: 16000,
      totalCostCop: 32000,
    });
    expect(resolveFuelAmounts({ gallons: 2.5, totalCostCop: 40000 })).toEqual({
      gallons: 2.5,
      pricePerGallonCop: 16000,
      totalCostCop: 40000,
    });
  });

  it("computes exact Full-to-Full km/gal accumulating intermediate partial fill-ups", () => {
    const analytics = computeFuelAndTcoAnalytics(
      [
        {
          date: "2026-11-01T12:00:00Z",
          odometerKm: 10000,
          fuelType: "corriente",
          gallons: 2.5,
          pricePerGallonCop: 15800,
          totalCostCop: 39500,
          isFullTank: true,
          stationBrand: "Terpel",
          ridingCondition: "city_traffic",
          loadType: "solo",
        },
        {
          // Partial fill-up mid-trip (1.0 gal)
          date: "2026-11-10T12:00:00Z",
          odometerKm: 10110,
          fuelType: "corriente",
          gallons: 1.0,
          pricePerGallonCop: 16000,
          totalCostCop: 16000,
          isFullTank: false,
          stationBrand: "Primax",
          ridingCondition: "highway",
          loadType: "passenger",
        },
        {
          // Next full fill-up (+1.5 gal -> total 2.5 gal over 250 km = 100 km/gal)
          date: "2026-11-20T12:00:00Z",
          odometerKm: 10250,
          fuelType: "extra",
          gallons: 1.5,
          pricePerGallonCop: 20000,
          totalCostCop: 30000,
          isFullTank: true,
          stationBrand: "Terpel",
          ridingCondition: "highway",
          loadType: "solo",
        },
      ],
      [
        {
          date: "2026-11-15T12:00:00Z",
          cost: 90000,
          maintenanceType: "oil_change",
        },
      ],
      { displacementCc: 200, currentOdometerKm: 10250 },
      new Date("2026-11-25T12:00:00Z"),
    );

    expect(analytics.avgKmPerGal).toBe(100);
    expect(analytics.fuelCostPerKmCop).toBe(184); // (16000 + 30000) / 250
    expect(analytics.currentMonthFuelCop).toBe(85500);
    expect(analytics.currentMonthMaintenanceCop).toBe(90000);
    expect(analytics.currentMonthTotalCop).toBe(175500);
    expect(analytics.stationRanking[0]?.brand).toBe("Terpel");
    expect(analytics.monthlyCosts6m).toHaveLength(6);
  });

  it("enforces 30-day full Verifik cooldown, blocks manual-date forgery & plate-swap resets, and builds cached diagnostic", () => {
    const now = new Date("2026-12-17T12:00:00Z").getTime();

    const blockedFull = evaluateFullVerifikCooldown(
      {
        fullDiagnosticLastSyncedAt: new Date("2026-12-10T12:00:00Z"),
        soatExpiryDate: new Date("2027-06-01T00:00:00Z"),
        rtmExpiryDate: new Date("2027-07-01T00:00:00Z"),
        isRuntVerified: true,
      },
      now,
    );
    expect(blockedFull.allowed).toBe(false);
    expect(blockedFull.servedFromCache).toBe(true);
    expect(blockedFull.remainingDays).toBe(23);

    // SEC-01: Forged manual expiry date (isRuntVerified = false) MUST NOT grant renewal bypass
    const forgedBypass = evaluateFullVerifikCooldown(
      {
        fullDiagnosticLastSyncedAt: new Date("2026-12-10T12:00:00Z"),
        soatExpiryDate: new Date("2026-12-18T00:00:00Z"),
        rtmExpiryDate: new Date("2027-07-01T00:00:00Z"),
        isRuntVerified: false,
      },
      now,
    );
    expect(forgedBypass.allowed).toBe(false);
    expect(forgedBypass.bypassedForRenewal).toBe(false);

    // Legitimate RUNT-verified renewal bypass when SOAT expires within 15 days
    const renewalBypass = evaluateFullVerifikCooldown(
      {
        fullDiagnosticLastSyncedAt: new Date("2026-12-10T12:00:00Z"),
        soatExpiryDate: new Date("2026-12-25T00:00:00Z"), // expires in 8 days!
        rtmExpiryDate: new Date("2027-07-01T00:00:00Z"),
        isRuntVerified: true,
      },
      now,
    );
    expect(renewalBypass.allowed).toBe(true);
    expect(renewalBypass.bypassedForRenewal).toBe(true);

    // SEC-01: External per-plate KV timestamp defeats plate-swap cooldown wipe
    const plateSwapBlocked = evaluateFullVerifikCooldown(
      {
        fullDiagnosticLastSyncedAt: null,
        soatExpiryDate: new Date("2027-06-01T00:00:00Z"),
        rtmExpiryDate: new Date("2027-07-01T00:00:00Z"),
        isRuntVerified: false,
      },
      now,
      "2026-12-15T12:00:00Z",
    );
    expect(plateSwapBlocked.allowed).toBe(false);
    expect(plateSwapBlocked.remainingDays).toBe(28);

    const blockedSimit = evaluateSimitCooldown(
      {
        finesLastCheckedAt: new Date("2026-12-12T12:00:00Z"),
        finesStatus: "VERIFICADO",
      },
      now,
    );
    expect(blockedSimit.allowed).toBe(false);
    expect(blockedSimit.remainingDays).toBe(10);

    // External KV timestamp also blocks SIMIT after plate swap
    const simitPlateSwapBlocked = evaluateSimitCooldown(
      {
        finesLastCheckedAt: null,
        finesStatus: null,
      },
      now,
      "2026-12-14T12:00:00Z",
    );
    expect(simitPlateSwapBlocked.allowed).toBe(false);
    expect(simitPlateSwapBlocked.remainingDays).toBe(12);

    const cachedDiag = buildCachedFullDiagnosticFromMoto(
      {
        plate: "SBQ88F",
        brand: "Honda",
        modelLine: "CB 160F",
        year: 2024,
        displacementCc: 162,
        color: "Negro",
        vinOrEngineNumber: null,
        isRuntVerified: true,
        soatExpiryDate: new Date("2027-06-01T00:00:00Z"),
        insuranceCompany: "SURA",
        policyNumber: "POL123",
        runtSoatStatus: "VIGENTE",
        rtmExpiryDate: new Date("2027-07-01T00:00:00Z"),
        runtCdaName: "CDA Norte",
        runtRtmStatus: "VIGENTE",
        finesCount: 0,
        finesTotalAmount: 0,
        finesStatus: "VERIFICADO",
        finesLastCheckedAt: new Date("2026-12-12T12:00:00Z"),
        finesDetails: [],
        taxesStatus: "AL_DIA",
        taxesPendingYears: [],
        fasecoldaCode: "012345",
        fasecoldaValue: 11000000,
        sibgaValuation: null,
        valuationDetails: null,
        sinisterCount: 0,
        sinisterStatus: "LIMPIO",
        sinisterDetails: [],
        picoYPlacaCity: "Bogotá",
        fullDiagnosticLastSyncedAt: new Date("2026-12-10T12:00:00Z"),
      },
      blockedFull,
    );
    expect(cachedDiag.vehicle.plate).toBe("SBQ88F");
    expect(cachedDiag.runtMessage).toBe(blockedFull.message);
  });

  it("evaluates multi-city Colombian Pico y Placa with motorcycle digit rules and holidays", () => {
    // Bogotá exempts motorcycles
    const bog = evaluatePicoYPlacaForCity({
      plate: "SBQ88F",
      municipality: "Bogotá",
      department: "Bogotá D.C.",
      referenceDate: new Date("2026-12-16T15:00:00Z"), // Wednesday
    });
    expect(bog.appliesToMotorcycles).toBe(false);
    expect(bog.hasRestrictionToday).toBe(false);

    // Medellín uses FIRST numeric digit: SBQ88F -> 8 -> restricted on Wednesday (3: [1, 8])
    const medWed = evaluatePicoYPlacaForCity({
      plate: "SBQ88F",
      municipality: "Medellín",
      department: "Antioquia",
      referenceDate: new Date("2026-12-16T15:00:00Z"), // Wed Dec 16, 2026
    });
    expect(medWed.appliedDigit).toBe(8);
    expect(medWed.hasRestrictionToday).toBe(true);

    // Christmas holiday Dec 25, 2026 -> Colombia holiday -> free circulation
    expect(getColombiaHolidaysSet(2026).has("2026-12-25")).toBe(true);
    const medHoliday = evaluatePicoYPlacaForCity({
      plate: "ABC34D", // first digit 3 -> normally Friday [3, 4]
      municipality: "Medellín",
      referenceDate: new Date("2026-12-25T15:00:00Z"),
    });
    expect(medHoliday.hasRestrictionToday).toBe(false);

    // Unverified rural municipality -> honest unverified response
    const rural = evaluatePicoYPlacaForCity({
      plate: "SBQ88F",
      municipality: "Barichara",
      department: "Santander",
    });
    expect(rural.isVerifiedCity).toBe(false);
    expect(rural.hasRestrictionToday).toBe(false);
    expect(listPicoYPlacaDepartments().length).toBeGreaterThanOrEqual(12);
  });

  it("evaluates Pre-Rodada trip readiness and 6-pillar bike health accurately", () => {
    const report = evaluateTripReadiness({
      moto: {
        brand: "Honda",
        modelLine: "CB 160F",
        plate: "SBQ88F",
        soatExpiryDate: "2026-12-19T00:00:00Z", // expires before return Dec 21!
        rtmExpiryDate: "2027-05-07T00:00:00Z",
        licenseExpiryDate: "2030-01-01T00:00:00Z",
        finesCount: 0,
        finesStatus: "VERIFICADO",
        finesLastCheckedAt: "2026-12-16T12:00:00Z",
      },
      oilRemainingKm: 300,
      departureDate: new Date("2026-12-18T12:00:00Z"),
      returnDate: new Date("2026-12-21T12:00:00Z"),
      destinationMunicipality: "Medellín",
      destinationDepartment: "Antioquia",
      distanceKm: 500,
      eventTitle: "Rodada Fin de Año BSK",
    });

    expect(report.ready).toBe(false);
    expect(report.overallStatus).toBe("blocker");
    expect(report.checks.find((c) => c.id === "soat")?.severity).toBe(
      "blocker",
    );
    expect(report.checks.find((c) => c.id === "oil_interval")?.severity).toBe(
      "warning",
    );

    const health = computeSixPillarBikeHealth({
      soatExpiryDate: "2027-03-24T00:00:00Z",
      rtmExpiryDate: "2027-05-07T00:00:00Z",
      licenseExpiryDate: "2030-05-01T00:00:00Z",
      finesCount: 0,
      finesStatus: "VERIFICADO",
      finesLastCheckedAt: "2026-12-16T00:00:00Z",
      currentOdometerKm: 12000,
      oilLifePercent: 80,
      hasOilLog: true,
      nowMs: new Date("2026-12-17T00:00:00Z").getTime(),
    });
    expect(health.score).toBe(6);
    expect(health.total).toBe(6);
    expect(health.nextStep).toBeNull();
  });
});
