import { BadRequestException, Logger } from "@nestjs/common";
import { ObjectId } from "mongodb";
import { getMongoDb } from "../../auth/better-auth";

export async function deleteBetterAuthUserRecords(
  betterAuthId: string | undefined,
  logger: Logger,
): Promise<void> {
  const cleanId = betterAuthId?.trim();
  if (!cleanId) {
    return;
  }

  const db = getMongoDb();
  try {
    const userFilters: (string | ObjectId)[] = [cleanId];
    const idFilters: Record<string, unknown>[] = [{ id: cleanId }];
    if (ObjectId.isValid(cleanId)) {
      const oid = new ObjectId(cleanId);
      userFilters.push(oid);
      idFilters.push({ _id: oid });
    }

    await db.collection("user").deleteOne({ $or: idFilters });
    await Promise.all([
      db.collection("session").deleteMany({ userId: { $in: userFilters } }),
      db.collection("account").deleteMany({ userId: { $in: userFilters } }),
      db.collection("passkey").deleteMany({ userId: { $in: userFilters } }),
      db.collection("twoFactor").deleteMany({ userId: { $in: userFilters } }),
    ]);
  } catch (err) {
    logger.error(
      `Failed to delete better-auth data: ${err instanceof Error ? err.message : String(err)}`,
    );
    throw new BadRequestException(
      "No se pudo eliminar completamente la cuenta de autenticación. Intenta de nuevo.",
    );
  }
}

async function purgeUserFromConvoys(userId: string): Promise<void> {
  const db = getMongoDb();
  // SEC-08: Purge deleted user from active/historical convoys and promote/deactivate groups cleanly
  const userConvoys = await db
    .collection("convoy_groups")
    .find({
      $or: [{ "members.userId": userId }, { "livePositions.userId": userId }],
    })
    .toArray();
  for (const convoy of userConvoys) {
    const remainingMembers = (
      (convoy.members as Array<{ userId?: string; role?: string }>) ?? []
    ).filter((m) => m.userId !== userId);
    const remainingPositions = (
      (convoy.livePositions as Array<{ userId?: string }>) ?? []
    ).filter((p) => p.userId !== userId);
    const currentLeader =
      typeof convoy.leaderUserId === "string" ? convoy.leaderUserId : "";
    const nextLeader =
      remainingMembers.length > 0 && currentLeader === userId
        ? (remainingMembers[0].userId ?? "")
        : currentLeader;
    if (remainingMembers.length > 0 && currentLeader === userId) {
      remainingMembers[0] = { ...remainingMembers[0], role: "leader" };
    }
    await db.collection("convoy_groups").updateOne(
      { _id: convoy._id },
      {
        $set: {
          members: remainingMembers,
          livePositions: remainingPositions,
          leaderUserId: nextLeader,
          isActive:
            remainingMembers.length > 0 ? Boolean(convoy.isActive) : false,
        },
      },
    );
  }
}

export async function redactUserCollections(
  userId: string,
  logger: Logger,
): Promise<void> {
  const db = getMongoDb();
  const userIdFilter = {
    userId: {
      $in: [
        userId,
        ...(ObjectId.isValid(userId) ? [new ObjectId(userId)] : []),
      ],
    },
  };

  try {
    await db.collection("transactions").updateMany(
      { userId },
      {
        $set: { webhookEvents: [] },
        $unset: {
          payerEmail: "",
          "companionData.fullName": "",
          "companionData.documentId": "",
          "companionData.phone": "",
          "companionData.email": "",
        },
      },
    );
    await db.collection("membershiptransactions").updateMany(
      { userId },
      {
        $set: { webhookEvents: [] },
        $unset: { payerEmail: "" },
      },
    );
    await db
      .collection("eventregistrations")
      .updateMany(
        { userId },
        { $set: { companionData: null, waiverAcceptedIp: null } },
      );
    await db
      .collection("courseenrollments")
      .updateMany({ userId }, { $set: { certificateId: null } });
    await db.collection("arpharequests").updateMany(
      { userId },
      {
        $set: {
          location: "[redacted]",
          coordinates: null,
          description: null,
          comment: null,
        },
      },
    );
    await db.collection("orders").updateMany(
      { userId },
      {
        $unset: {
          shippingAddress: "",
          shippingDestination: "",
          customerEmail: "",
          customerPhone: "",
        },
      },
    );
    await db.collection("shipping_quotations").deleteMany(userIdFilter);
    await db.collection("shipments").updateMany(userIdFilter, {
      $set: {
        recipientPiiEncrypted: null,
        recipientSummary: null,
        internalNotes: [],
      },
    });
    await db.collection("notifications").deleteMany({ userId });
    await db
      .collection("servicecredittransactions")
      .updateMany(
        { userId },
        { $set: { description: "[redacted on account deletion]" } },
      );
    await db.collection("customer_tickets").updateMany(
      { "customer.userId": userId },
      {
        $set: {
          "customer.name": "[usuario eliminado]",
          "customer.email": "[redacted]",
        },
        $unset: {
          "customer.phone": "",
          "customer.birdContactId": "",
        },
      },
    );
    await db.collection("customer_tickets").updateMany(
      { "customer.userId": userId, messages: { $type: "array", $ne: [] } },
      {
        $set: {
          "messages.$[].senderName": "[redacted]",
          "messages.$[].senderEmail": null,
        },
      },
    );
    await db.collection("garage_motorcycles").deleteMany(userIdFilter);
    await db.collection("garage_maintenance_logs").deleteMany(userIdFilter);
    await db.collection("garage_odometer_logs").deleteMany(userIdFilter);
    await db.collection("garage_fuel_logs").deleteMany(userIdFilter);
    await db.collection("rider_trips").deleteMany(userIdFilter);
    await db.collection("rider_saved_places").deleteMany(userIdFilter);
    await db.collection("sura_quotes").deleteMany(userIdFilter);
    await db.collection("sura_quote_quotas").deleteMany(userIdFilter);
    await db.collection("sura_policy_issuances").updateMany(userIdFilter, {
      $set: {
        vehiclePiiEncrypted: null,
        partiesPiiEncrypted: null,
        platePreview: null,
        vehicleSummary: null,
        policyNumber: null,
        suraMessage: null,
        impedimentos: [],
        statusHistory: [],
        internalNotes: [],
      },
    });

    await purgeUserFromConvoys(userId);

    await db.collection("savingsplans").updateMany(userIdFilter, {
      $unset: { "extensionRequest.reason": "" },
    });
    await db.collection("savingsrefundrequests").updateMany(userIdFilter, {
      $set: {
        bankDetails: {
          bankName: "[redacted]",
          accountType: "[redacted]",
          accountNumber: "[redacted]",
          accountHolderName: "[redacted]",
          identificationType: "[redacted]",
          identificationNumber: "[redacted]",
        },
      },
    });
    await db.collection("savingsrefundrequests").updateMany(
      { ...userIdFilter, legalEscalation: { $type: "object" } },
      {
        $set: {
          "legalEscalation.userStatement": "[redacted]",
        },
      },
    );
    await db.collection("savingsrefundrequests").updateMany(
      { ...userIdFilter, appeals: { $type: "array", $ne: [] } },
      {
        $set: {
          "appeals.$[].userExplanation": "[redacted]",
        },
      },
    );
  } catch (err) {
    logger.error(
      `approveDeletion: PII redaction partial failure for userId=${userId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
