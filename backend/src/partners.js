import { inFinancialEnvironment } from "./finance.js";
import { AdminAssets } from "./admin-assets.js";
import { validateCatalogImage } from "./restaurant-catalog.js";
import { randomUUID, randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { normalizePhone } from "./auth.js";
import { payoutAvailable } from "./partner-finance.js";
import { operationalAccruals } from "./operational-accounting.js";

const services = ["TAXI_DRIVER", "DELIVERY_RIDER"];
const stamp = () => new Date().toISOString();
const text = (value, label, maximum = 160) => {
  if (typeof value !== "string" || !value.trim() || value.length > maximum)
    throw new Error(`${label} is required (maximum ${maximum} characters)`);
  return value.trim();
};
const amount = (value, maximum = 10000000) => {
  if (!Number.isFinite(value) || value < 0 || value > maximum)
    throw new Error("Invalid financial amount");
  return value;
};

export class PartnerEngine {
  constructor(store, accounts, deliveryState, encryptionKey) {
    this.store = store;
    this.db = store.database;
    this.accounts = accounts;
    this.deliveryState = deliveryState;
    if (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== 32)
      throw new Error("Partner encryption key must be 32 bytes");
    this.key = encryptionKey;
  }

  seal(value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return {
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    };
  }

  open(value) {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      Buffer.from(value.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(value.tag, "base64"));
    return JSON.parse(
      Buffer.concat([
        decipher.update(Buffer.from(value.data, "base64")),
        decipher.final(),
      ]).toString(),
    );
  }

  documents(table) {
    const allowed = [
      "partner_applications",
      "partner_memberships",
      "partner_invitations",
      "fleet_vehicles",
      "partner_audit",
      "partner_settings",
    ];
    if (!allowed.includes(table)) throw new Error("Invalid partner table");
    return this.db
      .prepare(`SELECT document FROM ${table}`)
      .all()
      .map((row) => JSON.parse(row.document));
  }

  transaction(operation) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  audit(actor, action, reference, details = {}) {
    const event = {
      id: randomUUID(),
      actor: actor.id,
      action,
      reference,
      ...details,
      at: stamp(),
    };
    this.db
      .prepare("INSERT INTO partner_audit VALUES (?, ?)")
      .run(event.id, JSON.stringify(event));
  }

  membership(userId) {
    return this.documents("partner_memberships").find(
      (member) => member.userId === userId,
    );
  }
  settings() {
    return (
      this.documents("partner_settings")[0] || {
        prioritizeCompanyTaxi: false,
        prioritizeCompanyDelivery: false,
      }
    );
  }

  saveMember(member) {
    this.db
      .prepare(
        "INSERT INTO partner_memberships VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET driver_id=excluded.driver_id, document=excluded.document",
      )
      .run(member.userId, member.driverId, JSON.stringify(member));
  }

  requireAvailableVehicle(member, service = member.activeService || member.services[0]) {
    if (member.category !== "COMPANY_FLEET" || member.legacy) return;
    const selected = member.vehiclesByService?.[service];
    const id = typeof selected === "string" ? selected : member.vehicleId;
    const vehicle = this.documents("fleet_vehicles").find(
      (vehicle) =>
        vehicle.id === id &&
        vehicle.status === "ACTIVE" &&
        vehicle.companyId === member.companyId,
    );
    if (
      !vehicle ||
      (service === "TAXI_DRIVER" ? vehicle.type !== "CAR" : vehicle.type !== "MOTORCYCLE")
    )
      throw new Error("An active suitable company vehicle is required");
    const latestDocuments = new Map(
      (vehicle.documents || []).map((document) => [document.purpose, document]),
    );
    if (
      [...latestDocuments.values()].some(
        (document) => Date.parse(document.expiresAt + "T23:59:59.999Z") < Date.now(),
      )
    )
      throw new Error(
        "Company vehicle documents have expired. Admin must review updated documents.",
      );
    if (
      this.documents("partner_memberships").some(
        (other) =>
          other.userId !== member.userId &&
          other.status === "ACTIVE" &&
          (other.vehicleId === id ||
            Object.values(other.vehiclesByService || {}).includes(id)),
      )
    )
      throw new Error("The company vehicle is assigned to another active partner");
  }

  migrateLegacy() {
    this.transaction(() => {
      for (const account of this.accounts.filter(
        (account) => account.role === "partner" && account.driverId,
      )) {
        if (this.membership(account.id)) continue;
        const driver = this.deliveryState().drivers.find(
          (driver) => driver.id === account.driverId,
        );
        if (!driver) continue;
        this.saveMember({
          userId: account.id,
          driverId: driver.id,
          services:
            driver.role === "both"
              ? services
              : [driver.role === "taxi" ? "TAXI_DRIVER" : "DELIVERY_RIDER"],
          category:
            driver.deliveryProfile?.fleetType === "company"
              ? "COMPANY_FLEET"
              : "INDEPENDENT_PARTNER",
          companyId: null,
          vehicleOwnership: "PARTNER_OWNED",
          status: driver.suspended ? "SUSPENDED" : driver.approved ? "ACTIVE" : "PENDING",
          commissionRate: this.deliveryState().pricing.commission,
          payoutPolicy: "MANUAL",
          compensation: {
            type: "REVENUE_SHARE",
            share: 1 - this.deliveryState().pricing.commission,
            amount: 0,
          },
          name: account.name,
          vehicle: {
            label: driver.vehicle,
            type: driver.role === "delivery" ? "MOTORCYCLE" : "CAR",
            categories: driver.rideCategories || ["economy"],
          },
          createdAt: stamp(),
          legacy: true,
        });
        this.audit({ id: "migration" }, "LEGACY_PARTNER_LINKED", account.id);
      }
    });
  }

  profile(userId) {
    const row = this.db
      .prepare("SELECT document FROM customer_profiles WHERE user_id=?")
      .get(userId);
    return row
      ? JSON.parse(row.document)
      : { addresses: [], tickets: [], preferences: {} };
  }

  resolveUser(user, mode) {
    const profile = this.profile(user.id);
    const member = this.membership(user.id);
    const roles = [
      "CUSTOMER",
      ...(user.role === "admin" ? ["ADMIN"] : []),
      ...(member && member.status !== "PENDING" ? member.services : []),
    ];
    const requested =
      mode ||
      (user.role === "admin"
        ? "admin"
        : user.role === "partner" && member
          ? "partner"
          : "customer");
    const role =
      requested === "admin" && roles.includes("ADMIN")
        ? "admin"
        : requested === "partner" && member && member.status !== "PENDING"
          ? "partner"
          : "customer";
    return {
      ...user,
      name: profile.name || user.name,
      email: profile.email ?? user.email,
      profileImage: profile.profileImageId
        ? `/api/customer-images/${profile.profileImageId}`
        : null,
      roles,
      role,
      activeMode: role,
      driverId: role === "partner" ? member.driverId : undefined,
      partnerStatus: member?.status,
    };
  }

  project(state) {
    const settings = this.settings();
    for (const member of this.documents("partner_memberships")) {
      let driver = state.drivers.find((driver) => driver.id === member.driverId);
      if (!driver) {
        driver = {
          id: member.driverId,
          online: false,
          location: null,
          rating: null,
          eta: null,
        };
        state.drivers.push(driver);
      }
      const activeService = member.activeService || member.services[0];
      const selected = member.vehiclesByService?.[activeService];
      const vehicleId = typeof selected === "string" ? selected : member.vehicleId;
      const vehicle = vehicleId
        ? this.documents("fleet_vehicles").find((vehicle) => vehicle.id === vehicleId)
        : selected || member.vehicle;
      const expired =
        member.verification?.[activeService]?.licenceExpiry &&
        Date.parse(member.verification[activeService].licenceExpiry) < Date.now();
      const latestVehicleDocuments = new Map(
        (vehicle?.documents || []).map((document) => [document.purpose, document]),
      );
      const unavailableVehicle =
        member.category === "COMPANY_FLEET" &&
        !member.legacy &&
        (!vehicle ||
          vehicle.status !== "ACTIVE" ||
          [...latestVehicleDocuments.values()].some(
            (document) => Date.parse(document.expiresAt + "T23:59:59.999Z") < Date.now(),
          ));
      Object.assign(driver, {
        userId: member.userId,
        name: member.name,
        role:
          member.legacy && !member.activeService && member.services.length === 2
            ? "both"
            : activeService === "TAXI_DRIVER"
              ? "taxi"
              : "delivery",
        approved: member.status === "ACTIVE" && !expired && !unavailableVehicle,
        suspended: ["SUSPENDED", "INACTIVE"].includes(member.status),
        vehicle: vehicle?.label || "Vehicle awaiting assignment",
        rideCategories: vehicle?.categories || ["economy"],
        fleetProfile: {
          category: member.category,
          companyId: member.companyId,
          vehicleOwnership: vehicle?.ownership || member.vehicleOwnership,
          commissionRate: member.commissionRate,
          payoutPolicy: member.payoutPolicy,
          compensation: member.compensation,
          prioritizeTaxi: settings.prioritizeCompanyTaxi,
          prioritizeDelivery: settings.prioritizeCompanyDelivery,
          taxiZoneIds: member.taxiZoneIds || [],
          vehicleId: typeof selected === "string" ? selected : member.vehicleId || null,
        },
      });
      driver.deliveryProfile = {
        ...driver.deliveryProfile,
        enabled:
          member.services.includes("DELIVERY_RIDER") &&
          member.deliveryPreferences?.enabled !== false,
        fleetType: member.category === "COMPANY_FLEET" ? "company" : "independent",
        maxWeightKg:
          member.deliveryPreferences?.maxWeightKg || vehicle?.maxWeightKg || 20,
        sizes: member.deliveryPreferences?.sizes || vehicle?.sizes || ["small", "medium"],
        zoneIds:
          member.deliveryPreferences?.zoneIds || driver.deliveryProfile?.zoneIds || [],
      };
      if (!driver.approved || !vehicle) {
        driver.online = false;
        driver.location = null;
      }
    }
  }

  busy(driverId) {
    const state = this.store.read();
    return (
      state.rides.some(
        (ride) =>
          ride.driverId === driverId &&
          !["TRIP_COMPLETED", "CANCELLED"].includes(ride.status),
      ) ||
      state.packages.some(
        (delivery) =>
          delivery.riderId === driverId &&
          (!["DELIVERED", "CANCELLED", "FAILED_DELIVERY"].includes(delivery.status) ||
            ["REQUIRED", "IN_TRANSIT"].includes(delivery.returnStatus)),
      ) ||
      this.deliveryState().orders.some(
        (order) =>
          order.driverId === driverId &&
          !["completed", "cancelled"].includes(order.status),
      )
    );
  }

  syncDeliveryLedger() {
    this.transaction(() => {
      for (const original of this.deliveryState().ledger || []) {
        if (original.kind !== "driver_earning") continue;
        const key = `legacy-delivery-earning:${original.id}`;
        const entry = {
          ...original,
          operationKey: key,
          createdAt: original.at,
          source: "delivery-ledger",
          payable: true,
        };
        this.db
          .prepare("INSERT OR IGNORE INTO ride_ledger VALUES (?, ?, ?)")
          .run(original.id, key, JSON.stringify(entry));
      }
      const financial = this.store.read();
      let addedAccruals = 0;
      const jobs = [
        ...financial.rides.map((job) => [job, "taxi"]),
        ...financial.packages.map((job) => [job, "package"]),
        ...this.deliveryState()
          .orders.filter((job) => ["food", "errand"].includes(job.type))
          .map((job) => [job, job.type]),
      ];
      for (const [job, service] of jobs)
        for (const values of operationalAccruals(job, service)) {
          const entry = { id: randomUUID(), ...values };
          addedAccruals += this.db
            .prepare("INSERT OR IGNORE INTO ride_ledger VALUES (?, ?, ?)")
            .run(entry.id, entry.operationKey, JSON.stringify(entry)).changes;
        }
      if (addedAccruals)
        this.audit(
          { id: "system-accounting" },
          "OPERATIONAL_ACCRUALS_RECORDED",
          "ledger",
          { entries: addedAccruals },
        );
    });
  }

  application(id, user) {
    const application = this.documents("partner_applications").find(
      (application) => application.id === id,
    );
    if (!application || (user.role !== "admin" && application.userId !== user.id))
      throw new Error("Partner application not found");
    return application;
  }

  saveApplication(application) {
    this.db
      .prepare(
        "INSERT INTO partner_applications VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, document=excluded.document",
      )
      .run(
        application.id,
        application.userId,
        application.service,
        application.status,
        JSON.stringify(application),
      );
  }

  view(user) {
    const state = this.store.read();
    const member = this.membership(user.id);
    const ownApplications = this.documents("partner_applications")
      .filter((application) => user.role === "admin" || application.userId === user.id)
      .map((application) => ({
        ...application,
        fields: application.secure ? this.open(application.secure) : {},
        secure: undefined,
        documents: this.db
          .prepare(
            "SELECT id, purpose, mime, created_at FROM partner_documents WHERE application_id=?",
          )
          .all(application.id),
      }));
    const invitations = this.documents("partner_invitations").filter(
      (invite) => user.role === "admin" || invite.phone === normalizePhone(user.phone),
    );
    const visibleLedger = state.ledger.filter(
      (entry) =>
        inFinancialEnvironment(entry) &&
        (user.role === "admin" ||
          entry.customerId === user.id ||
          (member && entry.driverId === member.driverId)),
    );
    return {
      supportTickets:
        user.role === "admin"
          ? this.db
              .prepare("SELECT user_id, document FROM customer_profiles")
              .all()
              .flatMap((row) =>
                (JSON.parse(row.document).tickets || []).map((ticket) => ({
                  ...ticket,
                  userId: row.user_id,
                })),
              )
          : [],
      profile: this.profile(user.id),
      applications: ownApplications,
      membership: member,
      invitations,
      ledger:
        this.finance?.active() && member
          ? [
              ...visibleLedger,
              ...this.finance.partnerLedger(member.userId, member.driverId),
            ]
          : visibleLedger,
      payoutAvailable: member
        ? this.finance?.active()
          ? (this.finance.ledger.balance("DRIVER_AVAILABLE", member.userId) +
              this.finance.ledger.balance("RIDER_AVAILABLE", member.userId)) /
            100
          : payoutAvailable(state.ledger, member.driverId)
        : 0,
      settings: user.role === "admin" ? this.settings() : undefined,
      members:
        user.role === "admin"
          ? this.documents("partner_memberships").map((member) => ({
              ...member,
              availableEarnings: payoutAvailable(state.ledger, member.driverId),
            }))
          : [],
      vehicles: user.role === "admin" ? this.documents("fleet_vehicles") : [],
      accounts:
        user.role === "admin"
          ? this.accounts.map(({ id, name, phone }) => ({ id, name, phone }))
          : [],
      audit:
        user.role === "admin"
          ? this.documents("partner_audit").slice(-100).reverse()
          : [],
      stats: {
        orders:
          this.deliveryState().orders.filter(
            (order) => order.customerId === user.id && order.type !== "taxi",
          ).length +
          state.packages.filter((delivery) => delivery.customerId === user.id).length,
        rides: state.rides.filter((ride) => ride.customerId === user.id).length,
        rating: null,
      },
    };
  }

  upload(user, payload) {
    const application = this.application(payload.applicationId, user);
    if (
      application.userId !== user.id ||
      !["DRAFT", "CHANGES_REQUESTED"].includes(application.status)
    )
      throw new Error("Documents can be uploaded only to your editable application");
    if (
      ![
        "identity",
        "licence",
        "vehicle_registration",
        "insurance",
        "roadworthiness",
        "portrait",
      ].includes(payload.purpose)
    )
      throw new Error("Choose a document type");
    const match =
      typeof payload.dataUrl === "string" &&
      payload.dataUrl.match(
        /^data:(image\/jpeg|image\/png|application\/pdf);base64,([A-Za-z0-9+/=]+)$/,
      );
    if (!match) throw new Error("Upload a JPEG, PNG or PDF document");
    const bytes = Buffer.from(match[2], "base64");
    if (bytes.length < 10 || bytes.length > 3000000)
      throw new Error("Documents must be smaller than 3 MB");
    const valid =
      match[1] === "application/pdf"
        ? bytes.subarray(0, 5).toString() === "%PDF-"
        : match[1] === "image/png"
          ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    if (!valid) throw new Error("Document content does not match its file type");
    if (
      this.db
        .prepare("SELECT COUNT(*) AS count FROM partner_documents WHERE application_id=?")
        .get(application.id).count >= 24
    )
      throw new Error("Application document limit reached");
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO partner_documents VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(
        id,
        user.id,
        application.id,
        payload.purpose,
        match[1],
        Buffer.from(JSON.stringify(this.seal({ bytes: bytes.toString("base64") }))),
        stamp(),
      );
    this.audit(user, "DOCUMENT_UPLOADED", application.id, {
      documentId: id,
      purpose: payload.purpose,
    });
    return { id };
  }

  document(user, id) {
    const row = this.db.prepare("SELECT * FROM partner_documents WHERE id=?").get(id);
    if (!row || (user.role !== "admin" && row.user_id !== user.id)) return null;
    return {
      mime: row.mime,
      bytes: Buffer.from(
        this.open(JSON.parse(Buffer.from(row.content).toString())).bytes,
        "base64",
      ),
    };
  }

  handle(user, action, payload = {}) {
    return this.transaction(() => {
      if (action === "profile") {
        const profile = this.profile(user.id);
        if (payload.photo !== undefined) {
          if (payload.photo === null) {
            if (profile.profileImageId)
              this.db
                .prepare(
                  "DELETE FROM admin_assets WHERE id=? AND scope='CUSTOMER_IMAGE' AND owner_id=?",
                )
                .run(profile.profileImageId, user.id);
            delete profile.profileImageId;
          } else {
            validateCatalogImage(payload.photo);
            const image = new AdminAssets(this.db, this).save(
              "CUSTOMER_IMAGE",
              user.id,
              payload.photo,
            );
            if (profile.profileImageId)
              this.db
                .prepare(
                  "DELETE FROM admin_assets WHERE id=? AND scope='CUSTOMER_IMAGE' AND owner_id=?",
                )
                .run(profile.profileImageId, user.id);
            profile.profileImageId = image.id;
          }
        }
        if (payload.name !== undefined) profile.name = text(payload.name, "Name", 80);
        if (payload.email !== undefined) {
          if (
            typeof payload.email !== "string" ||
            payload.email.length > 254 ||
            (payload.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email))
          )
            throw new Error("Enter a valid email");
          profile.email = payload.email.trim().toLowerCase();
        }
        if (payload.addresses) {
          if (!Array.isArray(payload.addresses) || payload.addresses.length > 10)
            throw new Error("Save up to ten addresses");
          profile.addresses = payload.addresses.map((address) => ({
            id:
              typeof address.id === "string" && /^[a-f0-9-]{36}$/i.test(address.id)
                ? address.id
                : randomUUID(),
            label: text(address.label, "Address label", 40),
            address: text(address.address, "Address", 500),
          }));
        }
        if (payload.ticket) {
          if (profile.tickets.filter((ticket) => ticket.status === "OPEN").length >= 10)
            throw new Error(
              "You have ten open support requests. Please wait for support to respond.",
            );
          profile.tickets.push({
            id: randomUUID(),
            message: text(payload.ticket, "Support request", 1000),
            status: "OPEN",
            createdAt: stamp(),
          });
        }
        this.db
          .prepare(
            "INSERT INTO customer_profiles VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET document=excluded.document",
          )
          .run(user.id, JSON.stringify(profile));
        this.audit(user, "PROFILE_UPDATED", user.id);
        return { updated: true };
      }
      if (action === "draft") {
        if (!services.includes(payload.service))
          throw new Error("Choose a partner service");
        if (this.membership(user.id)?.services.includes(payload.service))
          throw new Error("You already have this approved partner role");
        let application = this.documents("partner_applications").find(
          (application) =>
            application.userId === user.id &&
            application.service === payload.service &&
            ["DRAFT", "SUBMITTED", "CHANGES_REQUESTED"].includes(application.status),
        );
        if (application?.status === "SUBMITTED")
          throw new Error("Application is awaiting admin review");
        application ||= {
          id: randomUUID(),
          userId: user.id,
          service: payload.service,
          status: "DRAFT",
          category: "INDEPENDENT_PARTNER",
          createdAt: stamp(),
        };
        const invitation = payload.invitationId
          ? this.documents("partner_invitations").find(
              (invite) =>
                invite.id === payload.invitationId &&
                invite.phone === normalizePhone(user.phone) &&
                invite.status === "PENDING" &&
                (application.invitationId === invite.id ||
                  Date.parse(invite.expiresAt) > Date.now()) &&
                invite.services.includes(payload.service),
            )
          : null;
        if (payload.invitationId && !invitation)
          throw new Error("Fleet invitation is unavailable or expired");
        if (invitation) {
          application.invitationId = invitation.id;
          application.category = "COMPANY_FLEET";
          application.companyId = invitation.companyId;
        }
        const fields = application.secure ? this.open(application.secure) : {};
        const allowed = [
          "fullName",
          "dateOfBirth",
          "address",
          "emergencyName",
          "emergencyPhone",
          "identityType",
          "identityNumber",
          "licenceNumber",
          "licenceExpiry",
          "vehicleType",
          "vehicleMake",
          "vehicleModel",
          "registration",
          "vehicleOwnership",
          "bankName",
          "bankCode",
          "bankAccountName",
          "bankAccountNumber",
          "consent",
        ];
        for (const key of allowed)
          if (payload.fields?.[key] !== undefined) {
            const value = payload.fields[key];
            if (key === "consent") {
              if (typeof value !== "boolean") throw new Error("Invalid consent");
            } else if (typeof value !== "string" || value.length > 500)
              throw new Error(`Invalid ${key}`);
            fields[key] = value;
          }
        if (this.finance?.bankAccounts) application.bankVerificationRequired = true;
        if (
          application.bankVerification &&
          this.finance?.bankAccounts &&
          application.bankVerification.fingerprint !==
            this.finance.bankAccounts.applicationBankFingerprint(fields)
        )
          application.bankVerification = null;
        application.secure = this.seal(fields);
        application.updatedAt = stamp();
        this.saveApplication(application);
        this.audit(user, "APPLICATION_DRAFT_SAVED", application.id);
        return { id: application.id };
      }
      if (action === "upload") return this.upload(user, payload);
      if (action === "service") {
        const member = this.membership(user.id);
        if (!member || !member.services.includes(payload.service))
          throw new Error("This service is not approved for your account");
        if (this.busy(member.driverId))
          throw new Error("Finish active jobs before changing services");
        this.requireAvailableVehicle(member, payload.service);
        member.activeService = payload.service;
        const selected = member.vehiclesByService?.[payload.service];
        if (typeof selected === "string") member.vehicleId = selected;
        else if (selected) {
          member.vehicle = selected;
          member.vehicleId = null;
        }
        const driver = this.deliveryState().drivers.find(
          (driver) => driver.id === member.driverId,
        );
        if (driver) {
          driver.online = false;
          driver.location = null;
        }
        this.saveMember(member);
        this.audit(user, "PARTNER_SERVICE_SELECTED", member.userId, {
          service: payload.service,
        });
        return { updated: true };
      }
      if (action === "submit") {
        if (this.phoneVerification) {
          const account = this.accounts.find((item) => item.id === user.id);
          if (
            !account?.phoneVerified ||
            account.phoneVerificationMode !== this.phoneVerification.config.mode
          )
            throw Object.assign(
              new Error(
                "Verify your account phone number before submitting your partner application.",
              ),
              { status: 403 },
            );
        }
        const application = this.application(payload.id, user);
        if (
          application.userId !== user.id ||
          !["DRAFT", "CHANGES_REQUESTED"].includes(application.status)
        )
          throw new Error("Only editable applications can be submitted");
        const fields = this.open(application.secure);
        if (
          this.finance?.bankAccounts &&
          !this.finance?.bankAccounts?.validApplication(application)
        )
          throw new Error("Verify your bank account before submitting this application");
        for (const key of [
          "fullName",
          "dateOfBirth",
          "address",
          "emergencyName",
          "emergencyPhone",
          "identityType",
          "identityNumber",
          "licenceNumber",
          "licenceExpiry",
          "bankName",
          "bankAccountName",
          "bankAccountNumber",
        ])
          text(fields[key], key);
        const age = (Date.now() - Date.parse(fields.dateOfBirth)) / (365.2425 * 86400000);
        if (!Number.isFinite(age) || age < 18 || age > 100)
          throw new Error("Applicants must be at least 18 years old");
        if (
          !normalizePhone(fields.emergencyPhone) ||
          !/^\d{10}$/.test(fields.bankAccountNumber)
        )
          throw new Error("Check emergency phone and ten-digit bank account number");
        if (
          !Number.isFinite(Date.parse(fields.licenceExpiry)) ||
          Date.parse(fields.licenceExpiry) < Date.now()
        )
          throw new Error("A current driving/riding licence is required");
        if (fields.consent !== true)
          throw new Error("Consent to verification and partner terms is required");
        if (application.category !== "COMPANY_FLEET")
          for (const key of [
            "vehicleType",
            "vehicleMake",
            "vehicleModel",
            "registration",
            "vehicleOwnership",
          ])
            text(fields[key], key);
        if (
          application.category !== "COMPANY_FLEET" &&
          !["PARTNER_OWNED", "RENTED"].includes(fields.vehicleOwnership)
        )
          throw new Error("Choose partner-owned or rented vehicle ownership");
        if (
          application.category !== "COMPANY_FLEET" &&
          (application.service === "TAXI_DRIVER"
            ? fields.vehicleType !== "CAR"
            : fields.vehicleType !== "MOTORCYCLE")
        )
          throw new Error("Choose a suitable vehicle for this service");
        const uploaded = this.db
          .prepare("SELECT purpose FROM partner_documents WHERE application_id=?")
          .all(application.id)
          .map((row) => row.purpose);
        const required =
          application.category === "COMPANY_FLEET"
            ? ["identity", "licence", "portrait"]
            : [
                "identity",
                "licence",
                "portrait",
                "vehicle_registration",
                "insurance",
                "roadworthiness",
              ];
        if (required.some((purpose) => !uploaded.includes(purpose)))
          throw new Error("Upload all required verification and vehicle documents");
        application.status = "SUBMITTED";
        application.submittedAt = stamp();
        application.consentVersion = "partner-2026-10-v1";
        this.saveApplication(application);
        this.audit(user, "APPLICATION_SUBMITTED", application.id);
        return { submitted: true };
      }
      if (user.role !== "admin") throw new Error("Admin access required");
      if (action === "support") {
        const profile = this.profile(payload.userId);
        const ticket = profile.tickets.find(
          (ticket) => ticket.id === payload.id && ticket.status === "OPEN",
        );
        if (!ticket) throw new Error("Support request not found");
        ticket.response = text(payload.response, "Support response", 1000);
        ticket.status = "RESOLVED";
        ticket.resolvedBy = user.id;
        ticket.resolvedAt = stamp();
        this.db
          .prepare("UPDATE customer_profiles SET document=? WHERE user_id=?")
          .run(JSON.stringify(profile), payload.userId);
        this.audit(user, "SUPPORT_REQUEST_RESOLVED", ticket.id);
        return { updated: true };
      }
      if (action === "review") {
        const application = this.application(payload.id, user);
        if (application.status !== "SUBMITTED")
          throw new Error("Only submitted applications can be reviewed");
        if (!["APPROVED", "REJECTED", "CHANGES_REQUESTED"].includes(payload.decision))
          throw new Error("Choose a review decision");
        const reason = text(payload.reason, "Review reason", 1000);
        if (payload.decision === "APPROVED") {
          const fields = this.open(application.secure);
          if (Date.parse(fields.licenceExpiry) < Date.now())
            throw new Error(
              "The applicant's licence expired during review. Request updated documents.",
            );
          const account = this.accounts.find(
            (account) => account.id === application.userId,
          );
          const member = this.membership(account.id) || {
            userId: account.id,
            driverId: `driver-${randomUUID()}`,
            name: fields.fullName,
            services: [],
            category: application.category,
            companyId: application.companyId || null,
            status: "ACTIVE",
            vehicleOwnership:
              application.category === "COMPANY_FLEET"
                ? "COMPANY_OWNED"
                : fields.vehicleOwnership,
            payoutPolicy: "MANUAL",
            commissionRate: 0.15,
            compensation: { type: "REVENUE_SHARE", share: 0.85, amount: 0 },
            createdAt: stamp(),
          };
          if (member.category !== application.category)
            throw new Error(
              "Review existing fleet affiliation before adding a different partner category",
            );
          if (this.membership(account.id) && this.busy(member.driverId))
            throw new Error("Finish active jobs before approving an additional service");
          member.services = [...new Set([...member.services, application.service])];
          if (member.status === "PENDING") member.status = "ACTIVE";
          member.activeService ||= application.service;
          member.vehiclesByService ||= {};
          member.verification ||= {};
          member.verification[application.service] = {
            applicationId: application.id,
            licenceExpiry: fields.licenceExpiry,
          };
          if (application.category === "COMPANY_FLEET") {
            const vehicle = this.documents("fleet_vehicles").find(
              (vehicle) =>
                vehicle.id === payload.vehicleId && vehicle.status === "ACTIVE",
            );
            if (
              !vehicle ||
              vehicle.companyId !== application.companyId ||
              this.documents("partner_memberships").some(
                (other) =>
                  other.userId !== member.userId &&
                  (other.vehicleId === vehicle.id ||
                    Object.values(other.vehiclesByService || {}).includes(vehicle.id)) &&
                  other.status === "ACTIVE",
              )
            )
              throw new Error("Assign an available company vehicle before approval");
            if (
              application.service === "TAXI_DRIVER"
                ? vehicle.type !== "CAR"
                : vehicle.type !== "MOTORCYCLE"
            )
              throw new Error(
                "Company vehicle is unsuitable for the application service",
              );
            member.vehiclesByService[application.service] = vehicle.id;
            if (member.activeService === application.service)
              member.vehicleId = vehicle.id;
            if (!this.membership(account.id)) {
              member.compensation = { type: "FIXED_PERIOD", amount: 0, share: 0 };
              member.commissionRate = 0;
            }
          } else {
            const vehicle = {
              label: `${fields.vehicleMake} ${fields.vehicleModel} · ${fields.registration}`,
              registration: fields.registration,
              type: fields.vehicleType,
              ownership: fields.vehicleOwnership,
              categories: ["economy"],
            };
            member.vehiclesByService[application.service] = vehicle;
            if (member.activeService === application.service) member.vehicle = vehicle;
          }
          member.approvedApplications = [
            ...new Set([...(member.approvedApplications || []), application.id]),
          ];
          this.saveMember(member);
          this.finance?.bankAccounts?.activateApplication(
            application,
            fields,
            account,
            user.id,
          );
          if (application.invitationId) {
            const invitation = this.documents("partner_invitations").find(
              (invite) => invite.id === application.invitationId,
            );
            if (
              invitation &&
              invitation.services.every((service) => member.services.includes(service))
            ) {
              invitation.status = "ACCEPTED";
              invitation.acceptedAt = stamp();
              this.db
                .prepare("UPDATE partner_invitations SET status=?, document=? WHERE id=?")
                .run(invitation.status, JSON.stringify(invitation), invitation.id);
            }
          }
        }
        Object.assign(application, {
          status: payload.decision,
          reviewedBy: user.id,
          reviewReason: reason,
          reviewedAt: stamp(),
        });
        this.saveApplication(application);
        this.audit(user, `APPLICATION_${payload.decision}`, application.id, { reason });
        return { reviewed: true };
      }
      if (action === "invite") {
        const phone = normalizePhone(payload.phone);
        if (
          !phone ||
          !Array.isArray(payload.services) ||
          !payload.services.length ||
          payload.services.some((service) => !services.includes(service))
        )
          throw new Error("Enter a phone number and fleet services");
        const invite = {
          id: randomUUID(),
          phone,
          services: [...new Set(payload.services)],
          companyId: text(payload.companyId, "Company name/ID", 80),
          status: "PENDING",
          createdAt: stamp(),
          expiresAt: new Date(Date.now() + 14 * 86400000).toISOString(),
        };
        this.db
          .prepare("INSERT INTO partner_invitations VALUES (?, ?, ?, ?)")
          .run(invite.id, phone, invite.status, JSON.stringify(invite));
        this.audit(user, "COMPANY_FLEET_INVITED", invite.id);
        return { id: invite.id };
      }
      if (action === "vehicle") {
        if (!["CAR", "MOTORCYCLE"].includes(payload.type))
          throw new Error("Choose a car or motorcycle");
        const vehicle = {
          id: randomUUID(),
          registration: text(
            payload.registration,
            "Vehicle registration",
            30,
          ).toUpperCase(),
          label: text(payload.label, "Make, model and plate", 150),
          type: payload.type,
          ownership: "COMPANY_OWNED",
          status: "ACTIVE",
          companyId: text(payload.companyId, "Company name/ID", 80),
          categories: ["economy"],
          maxWeightKg: amount(payload.maxWeightKg || 20, 100),
          sizes: ["small", "medium"],
        };
        this.db
          .prepare("INSERT INTO fleet_vehicles VALUES (?, ?, ?)")
          .run(vehicle.id, vehicle.registration, JSON.stringify(vehicle));
        this.audit(user, "FLEET_VEHICLE_ADDED", vehicle.id);
        return vehicle;
      }
      if (action === "member") {
        const member = this.membership(payload.userId);
        if (!member) throw new Error("Partner membership not found");
        if (this.busy(member.driverId))
          throw new Error(
            "Resolve or reassign the partner's active jobs before changing operations or pay policy",
          );
        if (!["ACTIVE", "SUSPENDED", "INACTIVE"].includes(payload.status))
          throw new Error("Invalid operational status");
        if (!["MANUAL", "WEEKLY", "MONTHLY"].includes(payload.payoutPolicy))
          throw new Error("Invalid payout policy");
        const commissionRate = amount(payload.commissionRate, 0.5);
        if (
          !["PER_JOB", "REVENUE_SHARE", "FIXED_PERIOD"].includes(payload.compensationType)
        )
          throw new Error("Invalid compensation type");
        member.status = payload.status;
        member.payoutPolicy = payload.payoutPolicy;
        member.commissionRate = commissionRate;
        member.compensation = {
          type: payload.compensationType,
          amount: amount(payload.compensationAmount),
          share: amount(payload.compensationShare, 1),
        };
        if (payload.vehicleId) {
          const vehicle = this.documents("fleet_vehicles").find(
            (vehicle) => vehicle.id === payload.vehicleId && vehicle.status === "ACTIVE",
          );
          if (
            member.category !== "COMPANY_FLEET" ||
            !vehicle ||
            vehicle.companyId !== member.companyId ||
            this.documents("partner_memberships").some(
              (other) =>
                other.userId !== member.userId &&
                other.vehicleId === vehicle.id &&
                other.status === "ACTIVE",
            )
          )
            throw new Error("Assign an available vehicle from this company");
          if (
            ((member.activeService || member.services[0]) === "TAXI_DRIVER" &&
              vehicle.type !== "CAR") ||
            ((member.activeService || member.services[0]) === "DELIVERY_RIDER" &&
              vehicle.type !== "MOTORCYCLE")
          )
            throw new Error("Vehicle does not support the partner's services");
          member.vehicleId = vehicle.id;
          (member.vehiclesByService ||= {})[member.activeService || member.services[0]] =
            vehicle.id;
        }
        if (member.status === "ACTIVE") this.requireAvailableVehicle(member);
        this.saveMember(member);
        this.audit(user, "PARTNER_OPERATIONS_UPDATED", member.userId, {
          reason: text(payload.reason, "Change reason", 500),
          status: member.status,
        });
        return { updated: true };
      }
      if (action === "capacity") {
        const member = this.membership(payload.userId);
        if (!member || !member.services.includes(payload.service))
          throw new Error("Partner is not approved for this service");
        if (this.busy(member.driverId))
          throw new Error(
            "Resolve active jobs before changing operating zones or capacity",
          );
        const zones =
          payload.service === "TAXI_DRIVER"
            ? this.store.read().settings.zones
            : this.store.read().packageSettings.zones;
        if (
          !Array.isArray(payload.zoneIds) ||
          payload.zoneIds.length > 20 ||
          payload.zoneIds.some(
            (id) =>
              !zones.some(
                (zone) =>
                  (zone.id || zone.name) === id &&
                  !zone.restricted &&
                  zone.enabled !== false,
              ),
          )
        )
          throw new Error("Choose valid enabled operational zones");
        if (payload.service === "TAXI_DRIVER")
          member.taxiZoneIds = [...new Set(payload.zoneIds)];
        else {
          if (
            typeof payload.enabled !== "boolean" ||
            !Number.isFinite(payload.maxWeightKg) ||
            payload.maxWeightKg < 0.1 ||
            payload.maxWeightKg > 100 ||
            !Array.isArray(payload.sizes) ||
            !payload.sizes.length ||
            payload.sizes.some((size) => !["small", "medium", "large"].includes(size))
          )
            throw new Error("Choose valid delivery capacity and package sizes");
          member.deliveryPreferences = {
            enabled: payload.enabled,
            maxWeightKg: payload.maxWeightKg,
            sizes: [...new Set(payload.sizes)],
            zoneIds: [...new Set(payload.zoneIds)],
            fleetType: member.category === "COMPANY_FLEET" ? "company" : "independent",
          };
        }
        this.saveMember(member);
        this.audit(user, "OPERATING_CAPACITY_UPDATED", member.userId, {
          service: payload.service,
          zoneIds: payload.zoneIds,
        });
        return { updated: true };
      }
      if (action === "settings") {
        if (
          typeof payload.prioritizeCompanyTaxi !== "boolean" ||
          typeof payload.prioritizeCompanyDelivery !== "boolean"
        )
          throw new Error("Invalid fleet priority");
        const settings = {
          prioritizeCompanyTaxi: payload.prioritizeCompanyTaxi,
          prioritizeCompanyDelivery: payload.prioritizeCompanyDelivery,
        };
        this.db
          .prepare(
            "INSERT INTO partner_settings VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET document=excluded.document",
          )
          .run(JSON.stringify(settings));
        this.audit(user, "FLEET_PRIORITY_UPDATED", "settings");
        return settings;
      }
      if (["payout", "compensation"].includes(action)) {
        if (this.finance?.active())
          throw new Error("Use the protected Finance & Revenue settlement workflow");
        const member = this.membership(payload.userId);
        if (!member) throw new Error("Partner not found");
        const value = amount(payload.amount);
        if (!Number.isSafeInteger(value) || value <= 0)
          throw new Error("Enter a positive whole-naira amount");
        const reference = text(payload.reference, "Payment/period reference", 120);
        const key = `partner:${action}:${member.driverId}:${reference}`;
        const previous = this.store
          .read()
          .ledger.find((entry) => entry.operationKey === key);
        if (previous) {
          if (previous.amount !== value)
            throw new Error("This reference already records a different amount");
          return { recorded: true };
        }
        if (
          action === "payout" &&
          payoutAvailable(this.store.read().ledger, member.driverId) < value
        )
          throw new Error("Payout exceeds available accrued earnings");
        const outstanding = this.store
          .read()
          .ledger.filter((entry) => entry.driverId === member.driverId)
          .reduce(
            (sum, entry) =>
              sum +
              (["commission_receivable", "company_cash_receivable"].includes(entry.kind)
                ? entry.amount
                : ["commission_settled", "company_cash_settled"].includes(entry.kind)
                  ? -entry.amount
                  : 0),
            0,
          );
        if (action === "payout" && outstanding > 0)
          throw new Error(
            "Reconcile outstanding partner cash collections before recording a payout",
          );
        if (
          action === "compensation" &&
          (member.category !== "COMPANY_FLEET" ||
            member.compensation.type !== "FIXED_PERIOD")
        )
          throw new Error(
            "Period compensation is for company partners with a fixed-period policy",
          );
        if (action === "compensation" && value !== member.compensation.amount)
          throw new Error("Compensation must match the admin-configured period amount");
        const entry = {
          id: randomUUID(),
          operationKey: key,
          driverId: member.driverId,
          kind: action === "payout" ? "partner_payout" : "company_compensation",
          amount: value,
          reference,
          actor: user.id,
          createdAt: stamp(),
        };
        this.db
          .prepare("INSERT INTO ride_ledger VALUES (?, ?, ?)")
          .run(entry.id, key, JSON.stringify(entry));
        this.audit(
          user,
          action === "payout" ? "PAYOUT_RECORDED" : "COMPENSATION_ACCRUED",
          member.userId,
          { amount: value, reference },
        );
        return { recorded: true };
      }
      throw new Error("Unknown partner operation");
    });
  }
}
