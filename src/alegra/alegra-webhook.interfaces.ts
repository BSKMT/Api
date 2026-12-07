/* ─── Warehouses & Multi-Branch Inventory ───────────────────────── */

export interface AlegraWarehouse {
  id: string;
  name: string;
  observations?: string | null;
  address?: string | null;
  isDefault?: boolean;
  status?: string;
}

export interface AlegraWarehouseCreate {
  name: string;
  address?: string;
  observations?: string;
  isDefault?: boolean;
}

export interface AlegraItemWarehouseStock {
  id: string;
  name?: string;
  observations?: string | null;
  isDefault?: boolean;
  status?: string;
  address?: string | null;
  initialQuantity?: number | string;
  availableQuantity?: number | string;
  minQuantity?: number | string | null;
  maxQuantity?: number | string | null;
}

/* ─── Item (Product/Service) ────────────────────────────────────── */

export interface AlegraItem {
  id: string;
  name: string;
  description: string | null;
  reference: string | null;
  price: Array<{
    id?: string;
    idPriceList?: string;
    price: number;
    main?: boolean;
  }>;
  type: string;
  productKey?: string | null;
  inventory: {
    unit: string;
    availableQuantity?: number;
    unitCost?: number;
    initialQuantity?: number;
    negativeSale?: boolean;
    warehouses?: AlegraItemWarehouseStock[];
  } | null;
  status: string;
}

export interface AlegraItemCreate {
  name: string;
  price: number | Array<{ idPriceList?: string; price: number }>;
  description?: string;
  reference?: string;
  type?: string;
  status?: "active" | "inactive";
  inventory?: {
    unit: string;
    unitCost: number;
    initialQuantity?: number;
    negativeSale?: boolean;
    warehouses?: Array<{
      id: string;
      initialQuantity: number;
      minQuantity?: number;
      maxQuantity?: number;
    }>;
  };
}

export interface AlegraItemUpdate {
  name?: string;
  description?: string;
  reference?: string;
  price?: number | Array<{ idPriceList?: string; price: number }>;
  status?: "active" | "inactive";
  inventory?: {
    unit?: string;
    unitCost?: number;
    negativeSale?: boolean;
  };
}

/* ─── Inventory Adjustments & Warehouse Transfers ───────────────── */

export interface AlegraInventoryAdjustmentItemInput {
  id: string;
  type: "in" | "out";
  unitCost: number;
  quantity: number;
}

export interface AlegraInventoryAdjustmentCreate {
  date: string;
  warehouse?: { id: string };
  observations?: string;
  items: AlegraInventoryAdjustmentItemInput[];
}

export interface AlegraInventoryAdjustmentResponse {
  id: string;
  date: string;
  observations?: string | null;
  warehouse?: AlegraWarehouse | null;
  items?: Array<{
    id: string;
    name?: string;
    quantity: number;
    type: "in" | "out";
    unitCost: number;
    reference?: string | null;
  }>;
}

export interface AlegraWarehouseTransferCreate {
  date: string;
  origin: { id: string };
  destination: { id: string };
  observations?: string;
  items: Array<{ id: string; quantity: number }>;
}

export interface AlegraWarehouseTransferResponse {
  id: string;
  date: string;
  observations?: string | null;
  origin?: AlegraWarehouse | null;
  destination?: AlegraWarehouse | null;
  items?: Array<{ id: string; name?: string; quantity: number | string }>;
}

/* ─── Webhook Subscription ──────────────────────────────────────── */

export interface AlegraWebhookSubscription {
  id: string;
  event: string;
  url: string;
}

export interface AlegraWebhookSubscriptionCreate {
  event: string;
  url: string;
}

/* ─── Webhook Event Payloads ────────────────────────────────────── */

export interface AlegraWebhookPayload {
  subject: string;
  message: {
    invoice?: {
      id: string;
      date?: string;
      dueDate?: string;
      status?: string;
      client?: { id: string; name?: string };
      warehouse?: { id: string; name?: string } | null;
      originApp?: string;
      total?: number;
      totalPaid?: number;
      balance?: number;
      items?: Array<{
        id: string;
        name?: string;
        reference?: string | null;
        price?: number;
        quantity?: number;
      }>;
      numberTemplate?: {
        id?: string;
        fullNumber?: string;
        prefix?: string;
        number?: string;
      };
      stamp?: {
        legalStatus?: string;
        cufe?: string;
        date?: string;
        warnings?: string[];
      };
      pdf?: string;
    };
    client?: {
      id: string;
      name: {
        firstName: string;
        secondName: string | null;
        lastName: string | null;
        secondLastName: string | null;
      };
      email: string | null;
      identification: string | null;
    };
    item?: {
      id: string;
      name: string;
      description: string | null;
      reference: string | null;
      status?: string;
      inventory: {
        unit: string;
        availableQuantity: number;
        warehouses?: AlegraItemWarehouseStock[];
      } | null;
    };
    inventoryAdjustment?: {
      id: string;
      warehouse?: { id: string };
      items?: Array<{ id: string; quantity: number; type: "in" | "out" }>;
    };
    warehouseTransfer?: {
      id: string;
      origin?: { id: string };
      destination?: { id: string };
      items?: Array<{ id: string; quantity: number }>;
    };
  };
}

/* ─── Bank Account ──────────────────────────────────────────────── */

export interface AlegraBankAccount {
  id: string;
  name: string;
  number: string | null;
  type: string;
  status: string;
}

/* ─── Seller ────────────────────────────────────────────────────── */

export interface AlegraSeller {
  id: string;
  name: string;
  identification: string | null;
  status: string;
}

/* ─── Tax ───────────────────────────────────────────────────────── */

export interface AlegraTax {
  id: string;
  name: string;
  percentage: number;
  status: string;
}

/* ─── API Error ─────────────────────────────────────────────────── */

export interface AlegraApiError {
  code: string;
  message: string;
}
