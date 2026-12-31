import { InventorySyncService } from "./inventory-sync.service";
import { BranchStatus } from "./schemas/branch.schema";

export interface MockInventorySyncOverrides {
  alegraItemStockWh1?: number;
  productInitialStock?: number;
  pendingQty?: number;
  eventMaxCap?: number;
  eventRegistered?: number;
  eventAlegraAvail?: number;
}

export function createMockInventorySyncService(
  overrides: MockInventorySyncOverrides,
) {
  const branchDoc = {
    _id: "branch-1",
    code: "CENTRAL",
    name: "Sede Central",
    status: BranchStatus.ACTIVE,
    isDefault: true,
    isOnlineFulfillmentEnabled: true,
    allowsPickup: true,
    allowsPosSales: true,
    alegraWarehouseId: "1",
  };

  const productDoc = {
    slug: "chaqueta-moto-pro",
    name: "Chaqueta Moto Pro",
    sku: "CHQ-PRO",
    status: "published",
    stock: overrides.productInitialStock ?? 3,
    lowStockThreshold: 2,
    alegraItemId: "48",
    alegraSyncStatus: "SYNCED",
    branchStocks: [
      {
        branchId: "branch-1",
        branchCode: "CENTRAL",
        branchName: "Sede Central",
        alegraWarehouseId: "1",
        stock: overrides.productInitialStock ?? 3,
        reserved: 0,
        available: overrides.productInitialStock ?? 3,
        minStock: 2,
        updatedAt: new Date(),
      },
    ],
    save: function () {
      return Promise.resolve(this);
    },
  };

  const eventDoc = {
    slug: "track-day-bsk",
    title: "Track Day BSK",
    status: "published",
    maxCapacity: overrides.eventMaxCap ?? 10,
    registeredCount: overrides.eventRegistered ?? 7,
    posSoldCount: 0,
    alegraItemId: "75",
    alegraWarehouseId: "1",
    alegraSyncEnabled: true,
    save: function () {
      return Promise.resolve(this);
    },
  };

  const configDoc = {
    _id: "cfg-1",
    key: "global",
    syncEnabled: true,
    strictLiveCheckOnCheckout: true,
    strictFailClosedOnAlegraError: false,
    lowStockAlertThreshold: 3,
    pendingOrderHoldMinutes: 30,
    posSalesPollingEnabled: true,
  };

  const pendingOrders =
    (overrides.pendingQty ?? 0) > 0
      ? [
          {
            branchId: "branch-1",
            items: [
              {
                productSlug: "chaqueta-moto-pro",
                quantity: overrides.pendingQty,
                branchId: "branch-1",
              },
            ],
          },
        ]
      : [];

  const branchModel = {
    find: () => ({
      sort: () => ({ lean: () => Promise.resolve([branchDoc]) }),
    }),
    findById: () => ({ lean: () => Promise.resolve(branchDoc) }),
  };

  const configModel = {
    findOne: () => Promise.resolve(configDoc),
    create: () => Promise.resolve(configDoc),
    updateOne: () => Promise.resolve({ modifiedCount: 1 }),
  };

  const productModel = {
    find: () => Promise.resolve([productDoc]),
    findOne: () => Promise.resolve(productDoc),
  };

  const orderModel = {
    find: () => ({
      select: () => ({ lean: () => Promise.resolve(pendingOrders) }),
    }),
  };

  const eventModel = {
    findOne: () => Promise.resolve(eventDoc),
  };

  const courseModel = {
    findOne: () => Promise.resolve(null),
  };

  const alegraService = {
    isAlegraEnabled: () => true,
    registerInventoryWebhookHandler: () => {},
    getItemById: (id: string) => {
      if (id === "48") {
        const qty = overrides.alegraItemStockWh1 ?? 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          item: {
            id: "48",
            name: "Chaqueta Moto Pro",
            description: null,
            reference: "CHQ-PRO",
            price: [{ price: 320000 }],
            type: "product",
            status: "active",
            inventory: {
              unit: "unit",
              availableQuantity: qty,
              warehouses: [
                { id: "1", name: "Central", availableQuantity: qty },
              ],
            },
          },
        });
      }
      const evtQty = overrides.eventAlegraAvail ?? 1;
      return Promise.resolve({
        ok: true,
        status: 200,
        item: {
          id: "75",
          name: "Track Day BSK",
          description: null,
          reference: "evt-track-day-bsk",
          price: [{ price: 150000 }],
          type: "product",
          status: "active",
          inventory: {
            unit: "unit",
            availableQuantity: evtQty,
            warehouses: [
              { id: "1", name: "Central", availableQuantity: evtQty },
            ],
          },
        },
      });
    },
  };

  const kvCache = {
    delete: () => Promise.resolve(),
    invalidatePrefix: () => Promise.resolve(),
  };

  const operationsService = {
    recordMovement: () => Promise.resolve(null),
  };

  const branchesService = {
    listBranches: () => Promise.resolve([branchDoc]),
    getDefaultBranch: () => Promise.resolve(branchDoc),
    syncWarehousesFromAlegra: () =>
      Promise.resolve({
        synced: 1,
        created: 0,
        updated: 1,
        warehouses: [],
      }),
  };

  const service = new InventorySyncService(
    branchModel as never,
    configModel as never,
    productModel as never,
    orderModel as never,
    eventModel as never,
    courseModel as never,
    alegraService as never,
    branchesService as never,
    operationsService as never,
    kvCache as never,
  );

  return { service, productDoc, eventDoc };
}
