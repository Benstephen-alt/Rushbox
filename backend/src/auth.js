import { restaurantPublished } from "./menu-import.js";
import { customerRestaurant } from "./restaurant-catalog.js";
import { partnerEarning } from "./partner-finance.js";
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";

export function normalizePhone(value) {
  if (typeof value !== "string") return null;
  const phone = value.trim().replace(/[\s()-]/g, "");
  if (/^0[789]\d{9}$/.test(phone)) return "+234" + phone.slice(1);
  if (/^234[789]\d{9}$/.test(phone)) return "+" + phone;
  if (/^\+[1-9]\d{7,14}$/.test(phone)) return phone;
  return null;
}

export const demoIdentities = [
  { id: "customer-1", phone: "08010000001", name: "Alex Demo", role: "customer" },
  { id: "admin-1", phone: "08010000002", name: "Operations Admin", role: "admin" },
  {
    id: "partner-1",
    phone: "08010000003",
    name: "Tunde Ajayi",
    role: "partner",
    driverId: "d1",
  },
];

// Passwords that were ever committed to source or docs. They are public, so an
// account still using one must not be able to sign in anywhere.
export const publishedDemoPasswords = Object.freeze(["RushBoxDemo!2026"]);
export const publishedPasswordError =
  "This account still uses the published demo password. Stop the server and run: npm run reset-password -- <phone>";

export function createDemoAccounts(password) {
  if (typeof password !== "string" || publishedDemoPasswords.includes(password))
    throw new Error("Choose a private demo password; the published one is not allowed");
  return demoIdentities.map((identity) => {
    const salt = randomBytes(16).toString("hex");
    const passwordHash = scryptSync(password, salt, 64).toString("hex");
    return { ...identity, salt, passwordHash };
  });
}

function publicUser(account) {
  const { id, phone, name, role, driverId, email, phoneVerified } = account;
  return {
    id,
    phone,
    name,
    role,
    driverId,
    email,
    phoneVerified: phoneVerified === true,
  };
}

export function createAuthentication(
  accounts,
  now = Date.now,
  persistAccounts = async () => {},
  resolveUser = (user) => user,
  mobileSessions = null,
  phoneVerification = null,
  credentials = null,
) {
  const sessions = new Map();
  const attempts = new Map();
  // Failed passwords per phone number, across all addresses, so rotating IPs
  // cannot brute-force one account.
  const accountFailures = new Map();
  const accountFailureLimit = 10;
  const accountFailureWindow = 15 * 60 * 1000;
  const sessionLifetime = 8 * 60 * 60 * 1000;
  let registrationQueue = Promise.resolve();
  const accountAllowed = (account) =>
    account &&
    (!account.phoneVerificationRequired ||
      (account.phoneVerified &&
        (!phoneVerification ||
          account.phoneVerificationMode === phoneVerification.config.mode)));

  function createSession(account) {
    const token = randomBytes(32).toString("hex");
    sessions.set(token, {
      user: publicUser(account),
      credentialVersion: credentials?.read(account.id)?.version || null,
      expiresAt: now() + sessionLifetime,
    });
    return { user: resolveUser(publicUser(account)), token };
  }

  function signup(payload, address) {
    const operation = registrationQueue.then(async () => {
      const timestamp = now();
      const key = "signup:" + address;
      const attempt = attempts.get(key);
      const currentAttempt =
        attempt && attempt.expiresAt > timestamp
          ? attempt
          : { count: 0, expiresAt: timestamp + 60000 };
      if (currentAttempt.count >= 5) {
        return { status: 429, error: "Too many signup attempts. Try again in a minute." };
      }
      currentAttempt.count += 1;
      attempts.set(key, currentAttempt);

      const name = typeof payload?.name === "string" ? payload.name.trim() : "";
      const phone = normalizePhone(payload?.phone);
      const password = payload?.password;
      const email =
        typeof payload?.email === "string" ? payload.email.trim().toLowerCase() : "";
      if (name.length < 2 || name.length > 80) {
        return { status: 400, error: "Enter a name between 2 and 80 characters" };
      }
      if (!phone) {
        return {
          status: 400,
          error:
            "Enter a Nigerian mobile number or international number beginning with +",
        };
      }
      if (typeof password !== "string" || password.length < 8 || password.length > 200) {
        return { status: 400, error: "Use a password between 8 and 200 characters" };
      }
      if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
        return { status: 400, error: "Enter a valid email address or leave it blank" };
      }
      const verification = phoneVerification?.authorize(
        payload.verificationToken,
        phone,
        "registration",
      );
      if (accounts.some((account) => normalizePhone(account.phone) === phone)) {
        return {
          status: 409,
          error: "An account already uses this phone number. Sign in instead.",
        };
      }
      const salt = randomBytes(16).toString("hex");
      const account = {
        id: "customer-" + randomUUID(),
        name,
        phone,
        email,
        role: "customer",
        salt,
        passwordHash: scryptSync(password, salt, 64).toString("hex"),
        phoneVerified: Boolean(verification),
        ...(verification
          ? {
              phoneVerifiedAt: new Date(verification.verifiedAt).toISOString(),
              phoneVerificationMode: verification.mode,
              phoneVerificationRequired: true,
            }
          : {}),
        createdAt: new Date(timestamp).toISOString(),
      };
      await persistAccounts([...accounts, account]);
      accounts.push(account);
      if (verification) phoneVerification.consume(verification, account.id);
      return createSession(account);
    });
    registrationQueue = operation.catch(() => {});
    return operation;
  }

  function login(phone, password, address) {
    const timestamp = now();
    for (const [key, record] of attempts) {
      if (record.expiresAt <= timestamp) attempts.delete(key);
    }
    for (const [token, session] of sessions) {
      if (session.expiresAt <= timestamp) sessions.delete(token);
    }
    for (const [key, record] of accountFailures) {
      if (record.expiresAt <= timestamp) accountFailures.delete(key);
    }
    const attempt = attempts.get(address) || { count: 0, expiresAt: timestamp + 60000 };
    if (attempt.count >= 10) {
      return { error: "Too many login attempts. Try again in a minute.", status: 429 };
    }
    attempt.count += 1;
    attempts.set(address, attempt);

    const normalized = normalizePhone(phone);
    const failure = normalized && accountFailures.get(normalized);
    if (failure && failure.count >= accountFailureLimit) {
      return {
        error:
          "Too many failed sign-in attempts for this account. Try again in 15 minutes.",
        status: 429,
      };
    }
    const account = accounts.find(
      (candidate) =>
        normalizePhone(candidate.phone) === normalized && normalized !== null,
    );
    const storedCredential = account && credentials?.read(account.id);
    const candidateHash = scryptSync(
      typeof password === "string" ? password : "",
      storedCredential?.salt || account?.salt || "unknown-account",
      64,
    );
    const expectedHash = account
      ? Buffer.from(storedCredential?.password_hash || account.passwordHash, "hex")
      : Buffer.alloc(64);
    if (!timingSafeEqual(candidateHash, expectedHash) || !account) {
      if (normalized) {
        const record = accountFailures.get(normalized) || {
          count: 0,
          expiresAt: timestamp + accountFailureWindow,
        };
        record.count += 1;
        accountFailures.set(normalized, record);
      }
      return { error: "Phone number or password is incorrect", status: 401 };
    }
    accountFailures.delete(normalized);
    if (publishedDemoPasswords.includes(password))
      return { error: publishedPasswordError, status: 403 };
    if (
      account.phoneVerificationRequired &&
      (!account.phoneVerified ||
        (phoneVerification &&
          account.phoneVerificationMode !== phoneVerification.config.mode))
    ) {
      return {
        error: "Please verify your phone number in this environment before signing in.",
        status: 403,
      };
    }
    return createSession(account);
  }

  function userForToken(token) {
    if (typeof token === "string" && token.startsWith("rbm_")) {
      const session = mobileSessions?.session(token);
      const account = session && accounts.find((item) => item.id === session.user_id);
      const user = accountAllowed(account)
        ? resolveUser(publicUser(account), session.mode)
        : null;
      return user?.role === session?.mode ? user : null;
    }
    const session = sessions.get(token);
    if (!session || session.expiresAt <= now()) {
      sessions.delete(token);
      return null;
    }
    const account = accounts.find((item) => item.id === session.user.id);
    if (
      !accountAllowed(account) ||
      (session.credentialVersion || null) !==
        (credentials?.read(account.id)?.version || null)
    )
      return null;
    return resolveUser(account ? publicUser(account) : session.user, session.mode);
  }

  function switchMode(token, mode, checkOnly = false) {
    if (!["customer", "partner", "admin"].includes(mode))
      throw new Error("Invalid account mode");
    const mobile = typeof token === "string" && token.startsWith("rbm_");
    const session = mobile ? mobileSessions?.session(token) : sessions.get(token);
    if (!userForToken(token)) throw new Error("Session expired");
    const account = mobile && accounts.find((item) => item.id === session.user_id);
    const user = resolveUser(mobile ? publicUser(account) : session.user, mode);
    if (!user || user.role !== mode || (mobile && mode === "admin"))
      throw new Error("This account does not have an approved role for that mode");
    if (!checkOnly) {
      if (mobile) mobileSessions.mode(token, mode);
      else session.mode = mode;
    }
    return user;
  }

  return {
    login,
    signup,
    changePhone(payload, user) {
      const operation = registrationQueue.then(async () => {
        const account = accounts.find((item) => item.id === user.id);
        if (!account)
          throw Object.assign(new Error("Account unavailable"), { status: 401 });
        const candidateHash = scryptSync(
          typeof payload.password === "string" ? payload.password : "",
          account.salt,
          64,
        );
        if (!timingSafeEqual(candidateHash, Buffer.from(account.passwordHash, "hex")))
          throw Object.assign(new Error("Your current password is incorrect"), {
            status: 403,
          });
        const phone = normalizePhone(payload.phone);
        const verification = phoneVerification.authorize(
          payload.verificationToken,
          phone,
          payload.purpose === "partner" ? "partner" : "phone_change",
          user.id,
        );
        if (
          accounts.some(
            (item) => item.id !== user.id && normalizePhone(item.phone) === phone,
          )
        )
          throw Object.assign(
            new Error("This phone number cannot be used. Contact support."),
            { status: 409 },
          );
        const updated = {
          ...account,
          phone,
          phoneVerified: true,
          phoneVerifiedAt: new Date(verification.verifiedAt).toISOString(),
          phoneVerificationMode: verification.mode,
        };
        await persistAccounts(
          accounts.map((item) => (item.id === account.id ? updated : item)),
        );
        Object.assign(account, updated);
        phoneVerification.consume(verification, account.id);
        return { user: resolveUser(publicUser(account)) };
      });
      registrationQueue = operation.catch(() => {});
      return operation;
    },
    userForToken,
    switchMode,
    mobileExchange: (token, deviceId) => {
      const user = userForToken(token);
      if (!user || !mobileSessions)
        throw Object.assign(new Error("Account unavailable"), { status: 401 });
      const credentials = mobileSessions.issue(user.id, deviceId, "customer");
      sessions.delete(token);
      const account = accounts.find((item) => item.id === user.id);
      return { ...credentials, user: resolveUser(publicUser(account), "customer") };
    },
    mobileRefresh: (token) =>
      mobileSessions.refresh(token, (id, mode) => {
        const account = accounts.find((item) => item.id === id);
        const user = accountAllowed(account)
          ? resolveUser(publicUser(account), mode)
          : null;
        return user?.role === mode ? user : null;
      }),
    mobileBiometricLogin: (token) =>
      mobileSessions.biometricLogin(token, (id, mode) => {
        const account = accounts.find((item) => item.id === id);
        const user = accountAllowed(account)
          ? resolveUser(publicUser(account), mode)
          : null;
        return user?.role === mode ? user : null;
      }),
    mobileRevokeInstallation: (token) => mobileSessions?.revokeInstallation(token),
    mobileRevokeBiometric: (token) => mobileSessions?.revokeBiometric(token),
    activateAdministrator: (payload) => {
      const operation = registrationQueue.then(async () => {
        const phone = normalizePhone(payload.phone),
          password = payload.password;
        if (
          typeof password !== "string" ||
          password.length < 12 ||
          password.length > 200 ||
          password !== payload.confirmPassword ||
          publishedDemoPasswords.includes(password)
        )
          throw Object.assign(
            new Error(
              "Use matching private administrator passwords of 12–200 characters.",
            ),
            { status: 400 },
          );
        const grant = phoneVerification.authorize(
          payload.verificationToken,
          phone,
          "ADMIN_ACTIVATION",
          "invite:" + payload.invitationId,
        );
        const previous = accounts.find((a) => normalizePhone(a.phone) === phone);
        if (previous?.role === "admin")
          throw Object.assign(
            new Error("The primary administrator requires protected recovery."),
            { status: 403 },
          );
        const salt = randomBytes(16).toString("hex");
        const account = {
          ...(previous || {
            id: "admin-account-" + randomUUID(),
            role: "customer",
            createdAt: new Date(now()).toISOString(),
          }),
          name: payload.firstName + " " + payload.lastName,
          email: payload.email,
          phone,
          salt,
          passwordHash: scryptSync(password, salt, 64).toString("hex"),
          phoneVerified: true,
          phoneVerifiedAt: new Date(now()).toISOString(),
          phoneVerificationMode: phoneVerification.config.mode,
        };
        await persistAccounts(
          previous
            ? accounts.map((a) => (a.id === previous.id ? account : a))
            : [...accounts, account],
        );
        if (previous) Object.assign(previous, account);
        else accounts.push(account);
        if (credentials?.read(account.id))
          credentials.db
            .prepare(
              "UPDATE password_reset_credentials SET salt=?,password_hash=?,version=?,changed_at=? WHERE user_id=?",
            )
            .run(salt, account.passwordHash, randomUUID(), now(), account.id);
        phoneVerification.consume(grant, account.id);
        for (const [token, session] of sessions)
          if (session.user.id === account.id) sessions.delete(token);
        mobileSessions?.database
          .prepare("UPDATE mobile_sessions SET revoked_at=? WHERE user_id=?")
          .run(now(), account.id);
        return account;
      });
      registrationQueue = operation.catch(() => {});
      return operation;
    },
    revokeUser: (userId) => {
      const account = accounts.find((item) => item.id === userId);
      if (account) accountFailures.delete(normalizePhone(account.phone));
      for (const [token, session] of sessions)
        if (session.user.id === userId) sessions.delete(token);
      mobileSessions?.database
        .prepare(
          "UPDATE mobile_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL",
        )
        .run(now(), userId);
    },
    logout: (token) => {
      mobileSessions?.revoke(token);
      return sessions.delete(token);
    },
  };
}

export function authorizeAction(user, action, payload, state) {
  if (user.role === "customer") {
    if (action === "cancel-ride")
      return state.orders.some(
        (order) =>
          order.id === payload.id &&
          order.type === "taxi" &&
          order.customerId === user.id,
      );
    return ["create", "quote", "service-quote", "ride-options"].includes(action);
  }
  if (user.role === "admin") {
    if (
      ["assign", "advance"].includes(action) &&
      state.orders.some((order) => order.id === payload.id && order.type === "taxi")
    )
      return false;
    return [
      "approve",
      "pricing",
      "assign",
      "reassign-delivery",
      "advance",
      "online",
    ].includes(action);
  }
  if (user.role === "partner") {
    if (["online", "driver-location"].includes(action))
      return payload.id === user.driverId;
    if (["advance", "reject"].includes(action)) {
      return state.orders.some(
        (order) => order.id === payload.id && order.driverId === user.driverId,
      );
    }
  }
  return false;
}

export function stateForUser(state, user, recommendations, customerProfile = () => null) {
  if (user.role === "admin") return { ...state, recommendations };
  if (user.role === "customer") {
    const orders = state.orders
      .filter((order) => order.customerId === user.id)
      .map(({ compensationPolicy, ...order }) => order);
    const assignedIds = new Set(orders.map((order) => order.driverId));
    const drivers = state.drivers
      .filter((driver) => assignedIds.has(driver.id))
      .map((driver) => ({
        id: driver.id,
        name: driver.name,
        vehicle: driver.vehicle,
        registration:
          driver.registration || driver.vehicle?.split("·")[1]?.trim() || null,
        color: driver.color || null,
        profilePhoto:
          typeof driver.profilePhoto === "string" &&
          driver.profilePhoto.startsWith("/api/packages/photos/")
            ? driver.profilePhoto
            : null,
        rating: driver.rating,
        eta: driver.eta,
        location:
          driver.online &&
          driver.location?.demo !== true &&
          orders.some(
            (order) =>
              (order.type === "taxi" ||
                (order.type === "errand" &&
                  ["accepted", "at_pickup", "in_progress"].includes(order.status))) &&
              order.driverId === driver.id &&
              !["completed", "cancelled"].includes(order.status),
          )
            ? driver.location
            : null,
      }));
    return {
      orders,
      drivers,
      vendors: state.vendors.filter(restaurantPublished).map(customerRestaurant),
      businessProfile: state.businessProfile,
      pricing: state.pricing,
      ledger: [],
      audit: [],
      recommendations: {},
      notifications: (state.notifications || []).filter(
        (notification) => notification.customerId === user.id,
      ),
    };
  }
  return {
    orders: state.orders
      .filter((order) => order.driverId === user.driverId)
      .map(({ pin, ...order }) => ({
        ...order,
        customer: customerProfile(order.customerId),
        estimatedPartnerEarning: partnerEarning(
          order.compensationPolicy,
          order.fee,
          state.pricing.commission,
        ),
      })),
    drivers: state.drivers.filter((driver) => driver.id === user.driverId),
    ledger: state.ledger.filter((entry) => entry.driverId === user.driverId),
    vendors: [],
    businessProfile: state.businessProfile,
    pricing: state.pricing,
    audit: [],
    recommendations: {},
    notifications: (state.notifications || []).filter(
      (notification) => notification.driverId === user.driverId,
    ),
  };
}

export function sessionCookie(token, secure = false) {
  return `rushbox_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${token ? 28800 : 0}${secure ? "; Secure" : ""}`;
}

export function tokenFromRequest(request) {
  const authorization = request.headers.authorization;
  // Never fall back to a cookie when an invalid explicit credential was supplied.
  if (authorization !== undefined) {
    return /^Bearer rbm_a_[a-f0-9]{64}$/.test(authorization)
      ? authorization.slice(7)
      : undefined;
  }
  const cookie = request.headers.cookie || "";
  return cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("rushbox_session="))
    ?.slice("rushbox_session=".length);
}
