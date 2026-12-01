import type { Express } from "express";
import { type Server } from "http";
import rateLimit from "express-rate-limit";
import { storage } from "./storage";
import { setupAuth, registerAuthRoutes } from "./replit_integrations/auth";
import {
  bulkGarmentSchema,
  garmentDetailsSchema,
  createFactoryWithCredentialsSchema,
  factoryLoginSchema,
  statusAfterScan,
  SCAN_LOCATIONS,
  SCAN_DIRECTIONS,
  GARMENT_COLOURS,
} from "@shared/schema";
import { timingSafeEqual } from "crypto";
import { z } from "zod";
import PDFDocument from "pdfkit";
import JsBarcode from "jsbarcode";
import { createCanvas } from "canvas";
import bcrypt from "bcryptjs";
import type { BroadcastFn } from "./websocket";
import { sendLabels, generateLabelJson, parseDpi } from "./labels";

// Constant-time string comparison, so the admin password can't be guessed by timing
function safeEqual(a: string | undefined, b: string | undefined): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// Start a fresh session on login (prevents session fixation)
function regenerateSession(req: any): Promise<void> {
  return new Promise((resolve, reject) =>
    req.session.regenerate((err: any) => (err ? reject(err) : resolve())),
  );
}

// Fields an admin may change on a factory
const updateFactorySchema = z
  .object({
    name: z.string().trim().min(1, "Factory name is required"),
    code: z
      .string()
      .trim()
      .min(1, "Code is required")
      .max(10, "Code must be 10 characters or less")
      .regex(/^[A-Z0-9]+$/, "Code must be uppercase letters and numbers only"),
    location: z.string().nullable(),
    username: z
      .string()
      .trim()
      .min(3, "Username must be at least 3 characters")
      .max(50)
      .regex(/^[a-z0-9_]+$/, "Username must be lowercase letters, numbers, and underscores only"),
    password: z.string().optional(),
    isActive: z.boolean(),
  })
  .partial();

function stripPasswordHash(obj: any) {
  if (!obj) return obj;
  const { passwordHash, ...rest } = obj;
  return rest;
}

export async function registerRoutes(
  httpServer: Server,
  app: Express,
  broadcast: BroadcastFn
): Promise<Server> {
  await setupAuth(app);
  registerAuthRoutes(app);

  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: { message: "Too many login attempts, try again later" },
  });

  const isAuthenticatedOrFactory = async (req: any, res: any, next: any) => {
    const session = req.session as any;
    
    if (session?.isAdmin) {
      req.isFactorySession = false;
      req.isAdminSession = true;
      return next();
    }
    
    if (session?.isFactoryUser && session?.factoryId) {
      // A factory that has been deactivated or deleted loses access immediately
      const factory = await storage.getFactory(session.factoryId);
      if (!factory || !factory.isActive) {
        return req.session.destroy(() =>
          res.status(401).json({ message: "This factory account is deactivated" }),
        );
      }
      req.isFactorySession = true;
      req.isAdminSession = false;
      req.factoryId = session.factoryId;
      req.factoryName = session.factoryName;
      return next();
    }
    
    return res.status(401).json({ message: "Authentication required" });
  };

  const ADMIN_USERNAME = process.env.ADMIN_USERNAME;
  const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

  if (!ADMIN_USERNAME || !ADMIN_PASSWORD) {
    console.warn("WARNING: ADMIN_USERNAME and ADMIN_PASSWORD must be set via environment variables");
  }

  app.post("/api/factory/login", loginLimiter, async (req, res) => {
    try {
      const validatedData = factoryLoginSchema.parse(req.body);
      
      // Check for admin login first
      if (
        ADMIN_USERNAME &&
        ADMIN_PASSWORD &&
        safeEqual(validatedData.username, ADMIN_USERNAME) &&
        safeEqual(validatedData.password, ADMIN_PASSWORD)
      ) {
        // Store admin session
        await regenerateSession(req);
        (req.session as any).isAdmin = true;
        (req.session as any).isFactoryUser = false;
        (req.session as any).factoryId = null;
        (req.session as any).factoryName = null;
        
        return res.json({
          success: true,
          isAdmin: true,
        });
      }
      
      // Check for factory login
      const factory = await storage.getFactoryByUsername(validatedData.username);
      if (!factory || !factory.passwordHash) {
        return res.status(401).json({ message: "Invalid username or password" });
      }
      
      const isValidPassword = await bcrypt.compare(validatedData.password, factory.passwordHash);
      if (!isValidPassword) {
        return res.status(401).json({ message: "Invalid username or password" });
      }
      
      if (!factory.isActive) {
        return res.status(403).json({ message: "This factory account is deactivated" });
      }
      
      // Store factory session
      await regenerateSession(req);
      (req.session as any).factoryId = factory.id;
      (req.session as any).factoryName = factory.name;
      (req.session as any).isFactoryUser = true;
      (req.session as any).isAdmin = false;
      
      res.json({
        success: true,
        factory: {
          id: factory.id,
          name: factory.name,
          code: factory.code,
        },
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: error.errors[0].message });
      }
      console.error("Factory login error:", error);
      res.status(500).json({ message: "Login failed" });
    }
  });

  // Session logout endpoint (for both admin and factory)
  app.post("/api/factory/logout", (req, res) => {
    req.session.destroy((err) => {
      if (err) {
        console.error("Session destroy error:", err);
      }
      res.clearCookie("connect.sid");
      res.json({ success: true });
    });
  });

  // Get current session (admin or factory)
  app.get("/api/factory/session", (req, res) => {
    const session = req.session as any;
    
    // Check for admin session
    if (session?.isAdmin) {
      return res.json({
        isLoggedIn: true,
        isAdmin: true,
      });
    }
    
    // Check for factory session
    if (session?.isFactoryUser && session?.factoryId) {
      return res.json({
        isLoggedIn: true,
        isAdmin: false,
        factoryId: session.factoryId,
        factoryName: session.factoryName,
      });
    }
    
    res.json({ isLoggedIn: false });
  });

  // Dashboard routes
  app.get("/api/dashboard/admin", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) {
        return res.status(403).json({ message: "Access denied" });
      }
      const stats = await storage.getAdminDashboardStats();
      const { missing } = await storage.getMissingReport({ days: MISSING_DAYS });
      res.json({
        ...stats,
        recentFactories: stats.recentFactories.map(stripPasswordHash),
        missingCount: missing.length,
        missingDays: MISSING_DAYS,
      });
    } catch (error) {
      console.error("Error fetching admin dashboard:", error);
      res.status(500).json({ message: "Failed to fetch dashboard data" });
    }
  });

  app.get("/api/dashboard/factory", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      let factoryId: string | null = null;
      
      if (req.isFactorySession) {
        factoryId = req.factoryId;
      } else if (req.isAdminSession) {
        return res.status(400).json({ message: "Admins should use admin dashboard" });
      } else {
        return res.status(400).json({ message: "No factory assigned" });
      }
      
      if (!factoryId) {
        return res.status(400).json({ message: "No factory assigned" });
      }
      
      const stats = await storage.getFactoryDashboardStats(factoryId);
      const { missing } = await storage.getMissingReport({ factoryId, days: MISSING_DAYS });
      res.json({ ...stats, missingCount: missing.length, missingDays: MISSING_DAYS });
    } catch (error) {
      console.error("Error fetching factory dashboard:", error);
      res.status(500).json({ message: "Failed to fetch dashboard data" });
    }
  });

  // Factory routes - admin only for listing all, factory users can only see their assigned factory
  app.get("/api/factories", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (req.isAdminSession) {
        const factories = await storage.getFactories();
        res.json(factories.map(stripPasswordHash));
      } else if (req.isFactorySession) {
        const factory = await storage.getFactory(req.factoryId);
        res.json(factory ? [stripPasswordHash(factory)] : []);
      } else {
        res.json([]);
      }
    } catch (error) {
      console.error("Error fetching factories:", error);
      res.status(500).json({ message: "Failed to fetch factories" });
    }
  });

  app.get("/api/factories/:id", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      const factory = await storage.getFactory(req.params.id as string);
      if (!factory) {
        return res.status(404).json({ message: "Factory not found" });
      }
      
      if (req.isFactorySession && factory.id !== req.factoryId) {
        return res.status(403).json({ message: "Access denied" });
      }
      
      res.json(stripPasswordHash(factory));
    } catch (error) {
      console.error("Error fetching factory:", error);
      res.status(500).json({ message: "Failed to fetch factory" });
    }
  });

  app.post("/api/factories", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) {
        return res.status(403).json({ message: "Only admins can create factories" });
      }

      const validatedData = createFactoryWithCredentialsSchema.parse(req.body);
      
      // Check if code already exists
      const existingCode = await storage.getFactoryByCode(validatedData.code);
      if (existingCode) {
        return res.status(400).json({ message: "Factory code already exists" });
      }
      
      // Check if username already exists
      const existingUsername = await storage.getFactoryByUsername(validatedData.username);
      if (existingUsername) {
        return res.status(400).json({ message: "Username already exists" });
      }
      
      // Hash the password
      const passwordHash = await bcrypt.hash(validatedData.password, 10);
      
      const factory = await storage.createFactoryWithPassword({
        name: validatedData.name,
        code: validatedData.code,
        location: validatedData.location,
        username: validatedData.username,
        passwordHash,
      });
      
      res.status(201).json({
        ...factory,
        passwordHash: undefined,
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: error.errors[0].message });
      }
      console.error("Error creating factory:", error);
      res.status(500).json({ message: "Failed to create factory" });
    }
  });

  app.patch("/api/factories/:id", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) {
        return res.status(403).json({ message: "Only admins can update factories" });
      }

      const parsed = updateFactorySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ message: parsed.error.errors[0].message });
      }
      const { password, ...otherData } = parsed.data;
      const updateData: any = { ...otherData };
      if (password && password.trim() !== "") {
        if (password.trim().length < 6) {
          return res.status(400).json({ message: "Password must be at least 6 characters" });
        }
        updateData.passwordHash = await bcrypt.hash(password, 10);
      }

      // Code and username must stay unique
      if (updateData.code) {
        const other = await storage.getFactoryByCode(updateData.code);
        if (other && other.id !== req.params.id) {
          return res.status(400).json({ message: "Factory code already exists" });
        }
      }
      if (updateData.username) {
        const other = await storage.getFactoryByUsername(updateData.username);
        if (other && other.id !== req.params.id) {
          return res.status(400).json({ message: "Username already exists" });
        }
      }

      const factory = await storage.updateFactory(req.params.id, updateData);
      if (!factory) {
        return res.status(404).json({ message: "Factory not found" });
      }
      res.json(stripPasswordHash(factory));
    } catch (error) {
      console.error("Error updating factory:", error);
      res.status(500).json({ message: "Failed to update factory" });
    }
  });

  // Correct a garment's type, size or colour (e.g. labels made as "Coverall"
  // that went on jackets). The printed label and its number don't change.
  app.patch("/api/garments/:id", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) return res.status(403).json({ message: "Only the admin can change garments" });
      const parsed = garmentDetailsSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ message: parsed.error.issues[0]?.message || "Invalid details" });
      }
      const { wholeLot, blocked, ...details } = parsed.data;
      const garment = await storage.getGarment(String(req.params.id));
      if (!garment) return res.status(404).json({ message: "Garment not found" });
      if (blocked === false) {
        const updated = await storage.setGarmentsBlocked([garment.id], null);
        if (Object.keys(details).length) await storage.updateGarmentDetails([garment.id], details);
        broadcast("garment_update", { garmentsEdited: updated });
        return res.json({ updated });
      }

      let ids = [garment.id];
      if (wholeLot) {
        const lotPrefix = garment.garmentId.replace(/-\d+$/, "-");
        ids = (await storage.getGarments(garment.factoryId))
          .filter((g) => g.garmentId.startsWith(lotPrefix))
          .map((g) => g.id);
      }
      const updated = await storage.updateGarmentDetails(ids, details);
      broadcast("garment_update", { garmentsEdited: updated });
      res.json({ updated });
    } catch (error) {
      console.error("Error updating garment:", error);
      res.status(500).json({ message: "Failed to update garment" });
    }
  });

  // Garment routes
  app.get("/api/garments", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      let factoryId: string | undefined;
      
      if (req.isAdminSession) {
        factoryId = req.query.factory as string | undefined;
      } else if (req.isFactorySession) {
        factoryId = req.factoryId;
      }
      
      const garments = await storage.getGarments(factoryId);
      const scannedIds = new Set(await storage.getScannedGarmentIds());
      res.json(garments.map((g) => ({ ...g, scanned: scannedIds.has(g.id) })));
    } catch (error) {
      console.error("Error fetching garments:", error);
      res.status(500).json({ message: "Failed to fetch garments" });
    }
  });

  app.post("/api/garments/bulk", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) {
        return res.status(403).json({ message: "Only admins can create garments" });
      }

      const validatedData = bulkGarmentSchema.parse(req.body);
      
      // Get factory for code prefix
      const factory = await storage.getFactory(validatedData.factoryId);
      if (!factory) {
        return res.status(404).json({ message: "Factory not found" });
      }

      // Generate garment IDs and create records
      const garmentsToCreate = [];
      const ts = new Date();
      const timestamp = `${ts.getFullYear()}${String(ts.getMonth() + 1).padStart(2, "0")}${String(ts.getDate()).padStart(2, "0")}${String(ts.getHours()).padStart(2, "0")}${String(ts.getMinutes()).padStart(2, "0")}${String(ts.getSeconds()).padStart(2, "0")}`;
      let seq = 1;
      
      for (const item of validatedData.garments) {
        const typeAbbrev = item.garmentType.replace(/\s+/g, "").substring(0, 2).toUpperCase();
        
        for (let i = 0; i < item.quantity; i++) {
          const garmentId = `${factory.code}-${typeAbbrev}-${item.size}-${timestamp}-${String(seq++).padStart(3, "0")}`;
          garmentsToCreate.push({
            garmentId,
            factoryId: validatedData.factoryId,
            garmentType: item.garmentType,
            size: item.size,
            colour: item.colour ?? null,
            status: "at_factory" as const,
          });
        }
      }

      const created = await storage.createGarments(garmentsToCreate);
      
      // Earliest creation time of this lot, so the client can print just these labels
      const createdTimes = created
        .map((g) => (g.createdAt ? new Date(g.createdAt).getTime() : NaN))
        .filter((t) => !isNaN(t));
      const createdSince = createdTimes.length
        ? new Date(createdTimes.reduce((a, b) => Math.min(a, b))).toISOString()
        : null;

      res.status(201).json({
        count: created.length,
        factoryId: validatedData.factoryId,
        factoryCode: factory.code,
        createdSince,
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: error.errors[0].message });
      }
      console.error("Error creating garments:", error);
      res.status(500).json({ message: "Failed to create garments" });
    }
  });

  // Scan routes
  app.post("/api/scan", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      const { garmentId, location, direction, clientScanId } = req.body ?? {};

      if (!garmentId || !location || !direction) {
        return res.status(400).json({ message: "Missing required fields" });
      }
      if (typeof garmentId !== "string" || garmentId.length > 100) {
        return res.status(400).json({ message: "Invalid garment ID" });
      }
      if (!SCAN_LOCATIONS.includes(location) || !SCAN_DIRECTIONS.includes(direction)) {
        return res.status(400).json({ message: "Invalid location or direction" });
      }
      if (req.isFactorySession && location !== "factory") {
        return res.status(403).json({ message: "Factory users can only scan at the factory" });
      }

      if (clientScanId) {
        const existing = await storage.getScanByClientId(clientScanId);
        if (existing) {
          return res.status(200).json({ garmentId, duplicate: true });
        }
      }

      const garment = await storage.getGarmentByGarmentId(garmentId);
      if (!garment) {
        return res.status(404).json({ message: "Unknown garment: " + garmentId });
      }

      let userId: string;
      let userFactoryId: string | null = null;
      
      if (req.isFactorySession) {
        userId = `factory:${req.factoryId}`;
        userFactoryId = req.factoryId;
      } else if (req.isAdminSession) {
        userId = "admin";
      } else {
        return res.status(401).json({ message: "Authentication required" });
      }

      // Validate factory access for factory users
      if (userFactoryId && garment.factoryId !== userFactoryId) {
        return res.status(403).json({ message: "This garment belongs to another factory" });
      }

      // A blocked label isn't a real garment: tell them to change the label
      if (garment.blockedAt) {
        return res.status(409).json({
          blocked: true,
          garmentId,
          message: `CHANGE THE LABEL: ${garmentId} is blocked${garment.blockedReason ? ` (${garment.blockedReason})` : ""}. Not counted. Put a new label on this garment and scan the new one.`,
        });
      }

      // The same label can't be scanned the same way twice in one day. A second
      // read is either the same jacket again or a second jacket wearing a copy
      // of the label, and neither may be counted twice.
      const dayStart = new Date();
      dayStart.setHours(0, 0, 0, 0);
      const earlier = await storage.getLatestScanSince(garment.id, location, direction, dayStart);
      if (earlier) {
        const at = earlier.scannedAt
          ? new Date(earlier.scannedAt).toLocaleTimeString("en-US", {
              timeZone: "Europe/Dublin",
              hour: "numeric",
              minute: "2-digit",
              hour12: true,
            })
          : "earlier";
        const way = direction === "OUT" ? "OUT" : "IN";
        if (earlier.batchId) {
          return res.status(409).json({
            duplicate: true,
            garmentId,
            firstScanAt: earlier.scannedAt,
            batchNumber: earlier.batchNumber,
            message: `${garmentId} was already scanned ${way} today at ${at}${earlier.batchNumber ? ` (batch ${earlier.batchNumber.slice(-4)})` : ""}. Not counted again. If this is a different jacket, its label is a copy: put a new label on it.`,
          });
        }
        // Scanned earlier today but that list was never saved as a batch: put
        // it in this batch without adding a second scan.
        return res.json({
          garmentId,
          garment,
          scanEvent: earlier,
          alreadyScanned: true,
          firstScanAt: earlier.scannedAt,
          message: `Already scanned ${way} today at ${at} but not saved in a batch, so it's added to this one (not counted twice). If this is a different jacket, its label is a copy: put a new label on it.`,
        });
      }

      const scanEvent = await storage.createScanEvent({
        garmentId: garment.id,
        location,
        direction,
        userId,
        batchId: null,
        clientScanId: clientScanId || null,
      });

      // IN: it's here. OUT at factory → heading to laundry; OUT at laundry → heading to factory
      await storage.updateGarmentStatus(garment.id, statusAfterScan(location, direction));

      broadcast("scan", { garmentId, direction, location }, garment.factoryId);

      res.json({
        garmentId,
        garment,
        scanEvent,
      });
    } catch (error) {
      console.error("Error processing scan:", error);
      res.status(500).json({ message: "Failed to process scan" });
    }
  });

  // ========================================================================
  // Missing garments: not scanned for MISSING_DAYS (default 28 = 4 weeks)
  // ========================================================================
  const MISSING_DAYS = (() => {
    const n = parseInt(process.env.MISSING_DAYS ?? "28", 10);
    return Number.isFinite(n) && n >= 0 ? n : 28;
  })();

  // Admins can filter by ?factory=; factory logins only ever see their own
  const missingScope = (req: any): string | undefined =>
    req.isAdminSession ? (req.query.factory as string | undefined) || undefined : req.factoryId;

  app.get("/api/missing", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      const report = await storage.getMissingReport({ factoryId: missingScope(req), days: MISSING_DAYS });
      res.json({ days: MISSING_DAYS, ...report });
    } catch (error) {
      console.error("Error fetching missing garments:", error);
      res.status(500).json({ message: "Failed to fetch missing garments" });
    }
  });

  app.post("/api/garments/:id/found", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) return res.status(403).json({ message: "Admin only" });
      const garment = await storage.markGarmentFound(req.params.id);
      if (!garment) return res.status(404).json({ message: "Garment not found" });
      broadcast("garment_update", { garmentId: garment.garmentId }, garment.factoryId);
      res.json(garment);
    } catch (error) {
      console.error("Error marking garment found:", error);
      res.status(500).json({ message: "Failed to mark garment as found" });
    }
  });

  app.post("/api/garments/:id/write-off", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) return res.status(403).json({ message: "Admin only" });
      const garment = await storage.writeOffGarment(req.params.id);
      if (!garment) return res.status(404).json({ message: "Garment not found" });
      broadcast("garment_update", { garmentId: garment.garmentId }, garment.factoryId);
      res.json(garment);
    } catch (error) {
      console.error("Error writing off garment:", error);
      res.status(500).json({ message: "Failed to write off garment" });
    }
  });

  // A4 PDF report of missing (and written-off) garments
  app.get("/api/missing/report", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      const factoryId = missingScope(req);
      const { missing, writtenOff } = await storage.getMissingReport({ factoryId, days: MISSING_DAYS });
      const factories = await storage.getFactories();
      const factoryName = new Map(factories.map((f) => [f.id, `${f.name} (${f.code})`]));
      const scopeName = factoryId ? factoryName.get(factoryId) || "Unknown factory" : "All factories";
      const fmt = (d: Date | null) =>
        d ? new Date(d).toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" }) : "-";
      const where = (g: any) =>
        g.lastSeenReason === "found"
          ? "Marked found"
          : g.lastSeenReason === "created"
            ? "Never scanned"
            : `${g.lastDirection} at ${g.lastLocation}`;

      const doc = new PDFDocument({ size: "A4", margin: 36 });
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="Missing_Garments_${stamp}.pdf"`);
      doc.pipe(res);

      doc.font("Helvetica-Bold").fontSize(16).text("Mr Bubbles Express — Missing Garments", { align: "center" });
      doc.font("Helvetica").fontSize(9).fillColor("#555")
        .text(`${scopeName}  ·  Not scanned for ${MISSING_DAYS} days or more  ·  Generated ${new Date().toLocaleString("en-GB")}`, { align: "center" });
      doc.fillColor("#000").moveDown(1);

      const cols = [
        { title: "Garment ID", w: 150 },
        { title: "Factory", w: 100 },
        { title: "Type", w: 75 },
        { title: "Size", w: 32 },
        { title: "Last seen", w: 58 },
        { title: "Where", w: 75 },
        { title: "Days", w: 33 },
      ];
      const table = (title: string, rows: any[], dateOf: (g: any) => Date | null) => {
        doc.font("Helvetica-Bold").fontSize(12).text(`${title} (${rows.length})`, 36);
        doc.moveDown(0.3);
        const header = () => {
          let x = 36;
          const y = doc.y;
          doc.font("Helvetica-Bold").fontSize(8);
          for (const c of cols) { doc.text(c.title, x, y, { width: c.w - 4, lineBreak: false }); x += c.w; }
          doc.moveTo(36, y + 11).lineTo(559, y + 11).lineWidth(0.5).stroke();
          doc.y = y + 15;
        };
        header();
        if (rows.length === 0) {
          doc.font("Helvetica").fontSize(9).text("None", 36);
        }
        for (const g of rows) {
          if (doc.y > 790) { doc.addPage(); header(); }
          const y = doc.y;
          const cells = [g.garmentId, factoryName.get(g.factoryId) || "-", g.garmentType, g.size, fmt(dateOf(g)), where(g), String(g.daysMissing)];
          let x = 36;
          doc.font("Helvetica").fontSize(8);
          // height + ellipsis keep every cell on one line
          cells.forEach((v, i) => { doc.text(v, x, y, { width: cols[i].w - 4, height: 10, ellipsis: true }); x += cols[i].w; });
          doc.y = y + 13;
        }
        doc.moveDown(1);
      };
      table("Missing", missing, (g) => g.lastSeenAt);
      table("Written off", writtenOff, (g) => g.lastSeenAt);
      doc.end();
    } catch (error) {
      console.error("Error generating missing report:", error);
      if (!res.headersSent) res.status(500).json({ message: "Failed to generate missing report" });
    }
  });

  // ========================================================================
  // Deleting (admin only, must re-type the admin password)
  // ========================================================================
  // Only wrong passwords count towards the limit
  const deleteLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    skipSuccessfulRequests: true,
    message: { message: "Too many wrong passwords. Try again in 15 minutes." },
  });

  // Returns true if the request may delete; otherwise sends the error response
  const confirmDeletePassword = (req: any, res: any): boolean => {
    if (!req.isAdminSession) {
      res.status(403).json({ message: "Only the admin can delete" });
      return false;
    }
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!ADMIN_PASSWORD || !safeEqual(password, ADMIN_PASSWORD)) {
      // 403 rather than 401, so the app doesn't treat it as being logged out
      res.status(403).json({ message: "Wrong password" });
      return false;
    }
    return true;
  };

  // "These are the only real ones": keep every garment of one colour that was
  // received at the laundry on a day, and block every other label of that
  // colour (spares, second labels). Scanning a blocked label says to change it.
  const blockOthersSchema = z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    colour: z.enum(GARMENT_COLOURS),
    factoryId: z.string().optional(),
  });
  const findOthersToBlock = async (date: string, colour: string, factoryId?: string) => {
    const [dayScans, all] = await Promise.all([
      storage.getScanEventsByDate(date, factoryId),
      storage.getGarments(factoryId),
    ]);
    const receivedIds = new Set(
      dayScans.filter((e) => e.location === "laundry" && e.direction === "IN").map((e) => e.garmentId),
    );
    const sameColour = all.filter((g) => (g.colour || "").toLowerCase() === colour.toLowerCase());
    const keep = sameColour.filter((g) => receivedIds.has(g.id) && !g.blockedAt);
    const block = sameColour
      .filter((g) => !receivedIds.has(g.id) && !g.blockedAt)
      .sort((a, b) => a.garmentId.localeCompare(b.garmentId));
    return { keep, block };
  };

  app.post("/api/garments/block-others/preview", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) return res.status(403).json({ message: "Only the admin can block labels" });
      const parsed = blockOthersSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ message: "Choose a day and a colour" });
      const { date, colour, factoryId } = parsed.data;
      const { keep, block } = await findOthersToBlock(date, colour, factoryId);
      res.json({
        keep: keep.length,
        block: block.map((g) => ({ garmentId: g.garmentId, garmentType: g.garmentType, size: g.size })),
      });
    } catch (error) {
      console.error("Error previewing label block:", error);
      res.status(500).json({ message: "Failed to work out which labels to block" });
    }
  });

  // No password: blocking deletes nothing and each label can be unblocked
  app.post("/api/garments/block-others", isAuthenticatedOrFactory, deleteLimiter, async (req: any, res) => {
    try {
      if (!req.isAdminSession) return res.status(403).json({ message: "Only the admin can block labels" });
      const parsed = blockOthersSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ message: "Choose a day and a colour" });
      const { date, colour, factoryId } = parsed.data;
      const { keep, block } = await findOthersToBlock(date, colour, factoryId);
      const day = new Date(date + "T12:00:00").toLocaleDateString("en-IE", { day: "numeric", month: "short" });
      const blocked = await storage.setGarmentsBlocked(
        block.map((g) => g.id),
        `not one of the ${keep.length} ${colour.toLowerCase()} items received on ${day}`,
      );
      broadcast("garment_update", { labelsBlocked: blocked });
      res.json({ kept: keep.length, blocked });
    } catch (error) {
      console.error("Error blocking labels:", error);
      res.status(500).json({ message: "Failed to block the labels" });
    }
  });

  // ── Label print record ───────────────────────────────────────────────────
  // The Windows app reports every label it printed, and asks before printing
  // which labels were printed before, so reprints can't quietly make two
  // jackets with the same number.
  const labelIdList = (value: unknown): string[] | null => {
    if (!Array.isArray(value) || value.length > 5000) return null;
    if (!value.every((v) => typeof v === "string" && v.length > 0 && v.length <= 50)) return null;
    return value as string[];
  };

  app.post("/api/labels/printed", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) return res.status(403).json({ message: "Only the admin prints labels" });
      const ids = labelIdList(req.body?.garmentIds);
      if (!ids) return res.status(400).json({ message: "garmentIds must be a list of label numbers" });
      const printer = typeof req.body?.printer === "string" ? req.body.printer.slice(0, 100) : null;
      const recorded = await storage.recordLabelPrints(ids, printer);
      res.json({ recorded });
    } catch (error) {
      console.error("Error recording label prints:", error);
      res.status(500).json({ message: "Failed to record the printed labels" });
    }
  });

  app.post("/api/labels/history", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) return res.status(403).json({ message: "Only the admin prints labels" });
      const ids = labelIdList(req.body?.garmentIds);
      if (!ids) return res.status(400).json({ message: "garmentIds must be a list of label numbers" });
      res.json({ history: await storage.getLabelPrintHistory(ids) });
    } catch (error) {
      console.error("Error reading label print history:", error);
      res.status(500).json({ message: "Failed to read the label print record" });
    }
  });

  // A label to check the printer with: no real garment number on it, so it can never be a duplicate
  app.get("/api/labels/test", isAuthenticatedOrFactory, async (req: any, res) => {
    if (!req.isAdminSession) return res.status(403).json({ message: "Only the admin prints labels" });
    generateLabelJson(
      res,
      [{ garmentId: "TEST-LABEL-NOT-A-GARMENT", garmentType: "TEST", size: "TEST", colour: null, factoryLine: "TEST LABEL - NOT A GARMENT" }],
      parseDpi(req.query.dpi),
    );
  });

  // ── Backups ─────────────────────────────────────────────────────────────
  // Full copy of every factory, garment, scan, batch and invoice, so the
  // garment records behind the heat-pressed labels can always be restored.
  const backupDate = () => new Date().toISOString().slice(0, 10);

  app.get("/api/backup", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) return res.status(403).json({ message: "Only the admin can download backups" });
      const data = await storage.exportAll();
      const factories = data.factories.map(({ passwordHash, ...f }: any) => f);
      const backup = {
        app: "LaundryTrack",
        version: 1,
        exportedAt: new Date().toISOString(),
        counts: {
          factories: factories.length,
          garments: data.garments.length,
          scanEvents: data.scanEvents.length,
          scanBatches: data.scanBatches.length,
          invoices: data.invoices.length,
          labelPrints: data.labelPrints.length,
        },
        ...data,
        factories,
      };
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="LaundryTrack_backup_${backupDate()}.json"`);
      res.setHeader("Cache-Control", "no-store");
      res.send(JSON.stringify(backup, null, 1));
    } catch (error) {
      console.error("Error creating backup:", error);
      res.status(500).json({ message: "Failed to create the backup" });
    }
  });

  app.get("/api/backup/garments.csv", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) return res.status(403).json({ message: "Only the admin can download backups" });
      const data = await storage.exportAll();
      const factoryById = new Map(data.factories.map((f) => [f.id, f]));
      const lastScan = new Map<string, Date>();
      for (const ev of data.scanEvents) {
        const t = ev.scannedAt ? new Date(ev.scannedAt) : null;
        if (!t) continue;
        const prev = lastScan.get(ev.garmentId);
        if (!prev || t > prev) lastScan.set(ev.garmentId, t);
      }
      const cell = (v: unknown) => {
        const text = v === null || v === undefined ? "" : String(v);
        return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
      };
      const rows = [["Garment ID", "Factory", "Factory code", "Type", "Size", "Colour", "Status", "Created", "Last scanned"]];
      const sorted = [...data.garments].sort((a, b) => a.garmentId.localeCompare(b.garmentId, undefined, { numeric: true }));
      for (const g of sorted) {
        const f = factoryById.get(g.factoryId);
        const scanned = lastScan.get(g.id);
        rows.push([
          g.garmentId,
          f?.name ?? "",
          f?.code ?? "",
          g.garmentType,
          g.size,
          g.colour ?? "",
          g.status === "at_laundry" ? "At laundry" : "At factory",
          g.createdAt ? new Date(g.createdAt).toISOString().replace("T", " ").slice(0, 16) : "",
          scanned ? scanned.toISOString().replace("T", " ").slice(0, 16) : "",
        ]);
      }
      // BOM so Excel opens it as UTF-8
      const csv = "\ufeff" + rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="LaundryTrack_garments_${backupDate()}.csv"`);
      res.setHeader("Cache-Control", "no-store");
      res.send(csv);
    } catch (error) {
      console.error("Error creating garment list:", error);
      res.status(500).json({ message: "Failed to create the garment list" });
    }
  });

  app.delete("/api/factories/:id", isAuthenticatedOrFactory, deleteLimiter, async (req: any, res) => {
    try {
      if (!confirmDeletePassword(req, res)) return;
      const result = await storage.deleteFactory(req.params.id);
      if (!result) return res.status(404).json({ message: "Factory not found" });
      broadcast("garment_update", { factoryDeleted: req.params.id });
      res.json({ success: true, ...result });
    } catch (error) {
      console.error("Error deleting factory:", error);
      res.status(500).json({ message: "Failed to delete factory" });
    }
  });

  // Correct one day's scans made with the wrong IN/OUT setting (admin password)
  app.post("/api/scan-dates/:date/set-direction", isAuthenticatedOrFactory, deleteLimiter, async (req: any, res) => {
    try {
      if (!confirmDeletePassword(req, res)) return;
      const date = String(req.params.date);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ message: "Invalid date format. Use YYYY-MM-DD" });
      }
      const { location, direction } = req.body ?? {};
      if (!["laundry", "factory"].includes(location) || !["IN", "OUT"].includes(direction)) {
        return res.status(400).json({ message: "Choose where and which way the garments went" });
      }
      const factoryId =
        typeof req.query.factory === "string" && req.query.factory && req.query.factory !== "all"
          ? req.query.factory
          : undefined;
      const result = await storage.setScanDateDirection(date, location, direction, factoryId);
      broadcast("garment_update", { scanDateCorrected: date });
      res.json({ success: true, ...result });
    } catch (error) {
      console.error("Error correcting scan date:", error);
      res.status(500).json({ message: "Failed to correct that day's scans" });
    }
  });

  // Delete one day's scans (a daily report). Garments and their labels are kept.
  app.delete("/api/scan-dates/:date", isAuthenticatedOrFactory, deleteLimiter, async (req: any, res) => {
    try {
      if (!confirmDeletePassword(req, res)) return;
      const date = String(req.params.date);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ message: "Invalid date format. Use YYYY-MM-DD" });
      }
      const factoryId =
        typeof req.query.factory === "string" && req.query.factory && req.query.factory !== "all"
          ? req.query.factory
          : undefined;
      const result = await storage.deleteScanDate(date, factoryId);
      broadcast("garment_update", { scanDateDeleted: date });
      res.json({ success: true, ...result });
    } catch (error) {
      console.error("Error deleting scan date:", error);
      res.status(500).json({ message: "Failed to delete that day's scans" });
    }
  });

  app.delete("/api/batches/:id", isAuthenticatedOrFactory, deleteLimiter, async (req: any, res) => {
    try {
      if (!confirmDeletePassword(req, res)) return;
      const batch = await storage.getBatch(req.params.id);
      const result = await storage.deleteBatch(req.params.id);
      if (!result) return res.status(404).json({ message: "Batch not found" });
      broadcast("batch_complete", { batchDeleted: req.params.id }, batch?.factoryId);
      res.json({ success: true, ...result });
    } catch (error) {
      console.error("Error deleting batch:", error);
      res.status(500).json({ message: "Failed to delete batch" });
    }
  });

  // Batch routes
  app.get("/api/batches", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      let factoryId: string | undefined;
      
      if (req.isAdminSession) {
        factoryId = undefined;
      } else if (req.isFactorySession) {
        factoryId = req.factoryId;
      }
      
      const batches = await storage.getBatches(factoryId);
      res.json(batches);
    } catch (error) {
      console.error("Error fetching batches:", error);
      res.status(500).json({ message: "Failed to fetch batches" });
    }
  });

  app.post("/api/batches", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      const { location, direction, factoryId, garmentIds, generateReport } = req.body;

      if (!location || !direction || !factoryId || !garmentIds?.length) {
        return res.status(400).json({ message: "Missing required fields" });
      }
      if (!SCAN_LOCATIONS.includes(location) || !SCAN_DIRECTIONS.includes(direction)) {
        return res.status(400).json({ message: "Invalid location or direction" });
      }
      if (
        !Array.isArray(garmentIds) ||
        garmentIds.length > 5000 ||
        garmentIds.some((g: unknown) => typeof g !== "string")
      ) {
        return res.status(400).json({ message: "Invalid garment list" });
      }
      if (req.isFactorySession && location !== "factory") {
        return res.status(403).json({ message: "Factory users can only scan at the factory" });
      }
      if (!(await storage.getFactory(factoryId))) {
        return res.status(404).json({ message: "Factory not found" });
      }

      let userId: string;
      let userFactoryId: string | null = null;
      
      if (req.isAdminSession) {
        userId = "admin";
        userFactoryId = null;
      } else if (req.isFactorySession) {
        userId = `factory:${req.factoryId}`;
        userFactoryId = req.factoryId;
      } else {
        return res.status(401).json({ message: "Authentication required" });
      }

      // Validate factory access for factory users
      if (userFactoryId && factoryId !== userFactoryId) {
        return res.status(403).json({ message: "Cannot create batch for another factory" });
      }

      const batchNumber = `BATCH-${Date.now()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;

      const completedBatch = await storage.createBatchWithScans({
        batchData: {
          batchNumber,
          factoryId,
          location,
          direction,
          userId,
          totalItems: garmentIds.length,
        },
        garmentIds,
        location,
        direction,
        userId,
      });

      broadcast("batch_complete", { batchNumber, totalItems: completedBatch.totalItems, factoryId, direction }, factoryId);

      res.status(201).json({
        batchId: completedBatch.id,
        batchNumber,
        totalItems: completedBatch.totalItems,
        reportUrl: generateReport ? `/api/batches/${completedBatch.id}/report` : null,
      });
    } catch (error) {
      console.error("Error creating batch:", error);
      res.status(500).json({ message: "Failed to create batch" });
    }
  });

  // Scans saved today that never got into a batch (the list on screen was lost:
  // logged out, refreshed, app closed). They can be saved as a batch as they are.
  const todayLocal = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const looseScansToday = async (location: string, direction: string, factoryId: string) => {
    const [events, garmentsList] = await Promise.all([
      storage.getScanEventsByDate(todayLocal(), factoryId),
      storage.getGarments(factoryId),
    ]);
    const code = new Map(garmentsList.map((g) => [g.id, g.garmentId]));
    const ids = new Set<string>();
    for (const e of events) {
      if (!e.batchId && e.location === location && e.direction === direction && code.has(e.garmentId)) {
        ids.add(code.get(e.garmentId)!);
      }
    }
    return Array.from(ids);
  };
  const looseParams = (req: any, src: any) => {
    const location = String(src?.location ?? "");
    const direction = String(src?.direction ?? "");
    const factoryId = req.isFactorySession ? req.factoryId : String(src?.factoryId ?? "");
    if (!SCAN_LOCATIONS.includes(location as any) || !SCAN_DIRECTIONS.includes(direction as any) || !factoryId) return null;
    if (req.isFactorySession && location !== "factory") return null;
    return { location, direction, factoryId };
  };

  app.get("/api/scans/unbatched", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      const p = looseParams(req, req.query);
      if (!p) return res.status(400).json({ message: "Choose where, which way and the factory" });
      const garmentIds = await looseScansToday(p.location, p.direction, p.factoryId);
      res.json({ count: garmentIds.length, garmentIds });
    } catch (error) {
      console.error("Error reading loose scans:", error);
      res.status(500).json({ message: "Failed to read today's scans" });
    }
  });

  app.post("/api/scans/unbatched/batch", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      const p = looseParams(req, req.body);
      if (!p) return res.status(400).json({ message: "Choose where, which way and the factory" });
      if (!(await storage.getFactory(p.factoryId))) return res.status(404).json({ message: "Factory not found" });
      const garmentIds = await looseScansToday(p.location, p.direction, p.factoryId);
      if (!garmentIds.length) return res.status(400).json({ message: "No scans from today are waiting for a batch" });
      const userId = req.isAdminSession ? "admin" : `factory:${req.factoryId}`;
      const batchNumber = `BATCH-${Date.now()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
      const completedBatch = await storage.createBatchWithScans({
        batchData: {
          batchNumber,
          factoryId: p.factoryId,
          location: p.location as any,
          direction: p.direction as any,
          userId,
          totalItems: garmentIds.length,
        },
        garmentIds,
        location: p.location as any,
        direction: p.direction as any,
        userId,
      });
      broadcast(
        "batch_complete",
        { batchNumber, totalItems: completedBatch.totalItems, factoryId: p.factoryId, direction: p.direction },
        p.factoryId,
      );
      res.status(201).json({ batchId: completedBatch.id, batchNumber, totalItems: completedBatch.totalItems });
    } catch (error) {
      console.error("Error batching loose scans:", error);
      res.status(500).json({ message: "Failed to save the batch" });
    }
  });

  // JSON data for in-app report viewing (batch)
  app.get("/api/batches/:id/data", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      const batch = await storage.getBatch(req.params.id as string);
      if (!batch) {
        return res.status(404).json({ message: "Batch not found" });
      }
      if (req.isFactorySession && batch.factoryId !== req.factoryId) {
        return res.status(403).json({ message: "Access denied to this batch" });
      }

      const factory = await storage.getFactory(batch.factoryId);
      const scanEventsData = await storage.getScanEventsByBatchId(batch.id);

      const allFactories = await storage.getFactories();
      const factoryMap = new Map(allFactories.map((f) => [f.id, f.name]));

      const resolveScanner = (uid: string) => {
        if (uid === "admin") return "Admin";
        if (uid.startsWith("factory:")) return factoryMap.get(uid.replace("factory:", "")) || uid;
        return uid;
      };

      const seen = new Set<string>();
      const deduped = scanEventsData.filter((ev) => {
        const dupKey = `${ev.garmentId}:${ev.direction}:${ev.location}`;
        if (seen.has(dupKey)) return false;
        seen.add(dupKey);
        return true;
      });

      const items = [];
      for (const ev of deduped) {
        const garment = await storage.getGarment(ev.garmentId);
        items.push({
          garmentId: garment?.garmentId || ev.garmentId,
          garmentType: garment?.garmentType || "-",
          size: garment?.size || "-",
          direction: ev.direction,
          location: ev.location,
          scannedAt: ev.scannedAt,
          scannedBy: resolveScanner(ev.userId),
          duplicate: false,
        });
      }

      res.json({
        batchNumber: batch.batchNumber,
        factoryName: factory?.name || "Unknown",
        factoryCode: factory?.code || "N/A",
        location: batch.location,
        direction: batch.direction,
        totalItems: batch.totalItems,
        createdAt: batch.createdAt,
        completedAt: batch.completedAt,
        scannedBy: resolveScanner(batch.userId),
        items,
      });
    } catch (error) {
      console.error("Error fetching batch data:", error);
      res.status(500).json({ message: "Failed to fetch batch data" });
    }
  });

  // JSON data for in-app report viewing (daily)
  app.get("/api/scan-dates/:date/data", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      const date = req.params.date as string;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ message: "Invalid date format. Use YYYY-MM-DD" });
      }

      let factoryId: string | undefined;
      if (req.isAdminSession) {
        factoryId = req.query.factory as string | undefined;
      } else if (req.isFactorySession) {
        factoryId = req.factoryId;
      }

      const scanEventsData = await storage.getScanEventsByDate(date, factoryId);
      const factoryName = factoryId
        ? (await storage.getFactory(factoryId))?.name || "Unknown"
        : "All Factories";

      const allFactories = await storage.getFactories();
      const factoryMap = new Map(allFactories.map((f) => [f.id, f.name]));

      const resolveScanner = (uid: string) => {
        if (uid === "admin") return "Admin";
        if (uid.startsWith("factory:")) return factoryMap.get(uid.replace("factory:", "")) || uid;
        return uid;
      };

      const seen = new Set<string>();
      const deduped = scanEventsData.filter((ev) => {
        const dupKey = `${ev.garmentId}:${ev.direction}:${ev.location}`;
        if (seen.has(dupKey)) return false;
        seen.add(dupKey);
        return true;
      });

      const inCount = deduped.filter((e) => e.direction === "IN").length;
      const outCount = deduped.filter((e) => e.direction === "OUT").length;

      const items = [];
      for (const ev of deduped) {
        const garment = await storage.getGarment(ev.garmentId);
        items.push({
          garmentId: garment?.garmentId || ev.garmentId,
          garmentType: garment?.garmentType || "-",
          size: garment?.size || "-",
          direction: ev.direction,
          location: ev.location,
          scannedAt: ev.scannedAt,
          scannedBy: resolveScanner(ev.userId),
          duplicate: false,
        });
      }

      res.json({
        date,
        factoryName,
        totalScans: deduped.length,
        inCount,
        outCount,
        items,
      });
    } catch (error) {
      console.error("Error fetching date scan data:", error);
      res.status(500).json({ message: "Failed to fetch scan data" });
    }
  });

  // PDF Report routes
  app.get("/api/batches/:id/report", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      const batch = await storage.getBatch(req.params.id as string);
      if (!batch) {
        return res.status(404).json({ message: "Batch not found" });
      }
      
      // Validate factory access for factory users
      if (req.isFactorySession && batch.factoryId !== req.factoryId) {
        return res.status(403).json({ message: "Access denied to this batch" });
      }

      const factory = await storage.getFactory(batch.factoryId);
      const rawScanEvents = await storage.getScanEventsByBatchId(batch.id);
      const batchSeen = new Set<string>();
      const scanEventsData = rawScanEvents.filter((ev) => {
        const dupKey = `${ev.garmentId}:${ev.direction}:${ev.location}`;
        if (batchSeen.has(dupKey)) return false;
        batchSeen.add(dupKey);
        return true;
      });

      // Create PDF document
      const doc = new PDFDocument({ size: "A4", margin: 50 });
      
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${batch.batchNumber}.pdf"`);
      
      doc.pipe(res);

      // Header
      doc.fontSize(24).font("Helvetica-Bold").text("Mr Bubbles Express", { align: "center" });
      doc.fontSize(10).font("Helvetica").text("Laundry & Linen Specialist", { align: "center" });
      doc.moveDown(0.5);
      doc.fontSize(8).fillColor("#666").text("ISO 9001 & ISO 45001 Certified | Drogheda, Co. Louth", { align: "center" });
      doc.fillColor("#000");
      doc.moveDown(2);

      // Title - include direction
      const reportTitle = batch.direction === "IN" ? "SCAN IN REPORT" : "SCAN OUT REPORT";
      doc.fontSize(18).font("Helvetica-Bold").text(reportTitle, { align: "center" });
      doc.moveDown(1);

      // Horizontal line
      doc.moveTo(50, doc.y).lineTo(545, doc.y).stroke();
      doc.moveDown(1);

      const fmtDateTime = (d: Date | string | null | undefined): string => {
        if (!d) return "-";
        const dt = typeof d === "string" ? new Date(d) : d;
        const dd = String(dt.getDate()).padStart(2, "0");
        const mm = String(dt.getMonth() + 1).padStart(2, "0");
        const yy = dt.getFullYear();
        const hh = String(dt.getHours()).padStart(2, "0");
        const mi = String(dt.getMinutes()).padStart(2, "0");
        const ss = String(dt.getSeconds()).padStart(2, "0");
        return `${dd}/${mm}/${yy}  ${hh}:${mi}:${ss}`;
      };

      // Resolve who scanned this batch
      let scannedByName = "Unknown";
      if (batch.userId === "admin") {
        scannedByName = "Admin";
      } else if (batch.userId.startsWith("factory:")) {
        const fId = batch.userId.replace("factory:", "");
        const f = await storage.getFactory(fId);
        scannedByName = f ? f.name : fId;
      }

      // Batch details
      doc.fontSize(12).font("Helvetica-Bold").text("Batch Details");
      doc.moveDown(0.5);

      doc.fontSize(11).font("Helvetica");
      doc.text(`Batch Number: `, { continued: true }).font("Helvetica-Bold").text(batch.batchNumber);
      doc.font("Helvetica").text(`Factory: `, { continued: true }).font("Helvetica-Bold").text(`${factory?.name || "Unknown"} (${factory?.code || "N/A"})`);
      doc.font("Helvetica").text(`Scanned By: `, { continued: true }).font("Helvetica-Bold").text(scannedByName);
      doc.font("Helvetica").text(`Location: `, { continued: true }).font("Helvetica-Bold").text(batch.location);
      doc.font("Helvetica").text(`Direction: `, { continued: true }).font("Helvetica-Bold").text(batch.direction === "IN" ? "Scan IN" : "Scan OUT");
      doc.font("Helvetica").text(`Total Items: `, { continued: true }).font("Helvetica-Bold").text(String(scanEventsData.length));
      doc.moveDown(0.5);
      doc.font("Helvetica").text(`Created: `, { continued: true }).text(fmtDateTime(batch.createdAt));
      doc.text(`Completed: `, { continued: true }).text(batch.completedAt ? fmtDateTime(batch.completedAt) : "Pending");
      
      doc.moveDown(1.5);

      if (scanEventsData.length > 0) {
        doc.fontSize(12).font("Helvetica-Bold").text("Scanned Items");
        doc.moveDown(0.5);
        
        const tableTop = doc.y;
        const col1 = 50;
        const col2 = 80;
        const col3 = 250;
        const col4 = 360;
        
        doc.fontSize(10).font("Helvetica-Bold");
        doc.text("#", col1, tableTop);
        doc.text("Garment ID", col2, tableTop);
        doc.text("Type / Size", col3, tableTop);
        doc.text("Scan Time", col4, tableTop);
        
        doc.moveDown(0.3);
        doc.moveTo(50, doc.y).lineTo(545, doc.y).stroke();
        doc.moveDown(0.3);

        doc.font("Helvetica").fontSize(9);
        let rowY = doc.y;
        const lineHeight = 14;
        
        for (let i = 0; i < scanEventsData.length; i++) {
          const event = scanEventsData[i];
          
          if (rowY > doc.page.height - 100) {
            doc.addPage();
            rowY = 50;
          }
          
          const garment = await storage.getGarment(event.garmentId);
          const displayId = garment?.garmentId || event.garmentId;
          const typeSize = garment ? `${garment.garmentType} / ${garment.size}` : "-";
          const scanTime = fmtDateTime(event.scannedAt);
          doc.text(String(i + 1), col1, rowY);
          doc.text(displayId, col2, rowY);
          doc.text(typeSize, col3, rowY);
          doc.text(scanTime, col4, rowY);
          
          rowY += lineHeight;
        }
        
        doc.y = rowY;
        doc.moveDown(1);
      }

      // Footer
      doc.moveTo(50, doc.y).lineTo(545, doc.y).stroke();
      doc.moveDown(0.5);
      doc.fontSize(9).fillColor("#666").text(`Generated: ${new Date().toLocaleString()}`, { align: "center" });
      doc.text("Mr Bubbles Express | 086 270 9299 | info@mrbubblesexpress.com", { align: "center" });

      doc.end();
    } catch (error) {
      console.error("Error generating report:", error);
      if (!res.headersSent) res.status(500).json({ message: "Failed to generate report" });
    }
  });

  // Scan dates (grouped by day)
  app.get("/api/scan-dates", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      let factoryId: string | undefined;

      if (req.isAdminSession) {
        factoryId = req.query.factory as string | undefined;
      } else if (req.isFactorySession) {
        factoryId = req.factoryId;
      }

      const dates = await storage.getScanDates(factoryId);
      res.json(dates);
    } catch (error) {
      console.error("Error fetching scan dates:", error);
      res.status(500).json({ message: "Failed to fetch scan dates" });
    }
  });

  // PDF report for a specific date
  app.get("/api/scan-dates/:date/report", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      const date = req.params.date as string;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ message: "Invalid date format. Use YYYY-MM-DD" });
      }

      let factoryId: string | undefined;
      if (req.isAdminSession) {
        factoryId = req.query.factory as string | undefined;
      } else if (req.isFactorySession) {
        factoryId = req.factoryId;
      }

      const rawScanEventsData = await storage.getScanEventsByDate(date, factoryId);
      const dailySeen = new Set<string>();
      const scanEventsData = rawScanEventsData.filter((ev) => {
        const dupKey = `${ev.garmentId}:${ev.direction}:${ev.location}`;
        if (dailySeen.has(dupKey)) return false;
        dailySeen.add(dupKey);
        return true;
      });

      const factoryName = factoryId
        ? (await storage.getFactory(factoryId))?.name || "Unknown"
        : "All Factories";

      const displayDate = new Date(date + "T12:00:00").toLocaleDateString("en-GB", {
        weekday: "long",
        year: "numeric",
        month: "long",
        day: "numeric",
      });

      const fmtDT = (d: Date | string | null | undefined): string => {
        if (!d) return "-";
        const dt = typeof d === "string" ? new Date(d) : d;
        const hh = String(dt.getHours()).padStart(2, "0");
        const mi = String(dt.getMinutes()).padStart(2, "0");
        const ss = String(dt.getSeconds()).padStart(2, "0");
        return `${hh}:${mi}:${ss}`;
      };

      // Pre-load factory names for "Scanned By" column
      const factoryCache = new Map<string, string>();
      const allFactories = await storage.getFactories();
      for (const f of allFactories) {
        factoryCache.set(f.id, f.name);
      }

      const resolveScanner = (userId: string): string => {
        if (userId === "admin") return "Admin";
        if (userId.startsWith("factory:")) {
          const fId = userId.replace("factory:", "");
          return factoryCache.get(fId) || fId;
        }
        return userId;
      };

      const doc = new PDFDocument({ size: "A4", margin: 40 });

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `inline; filename="Scan_Report_${date}.pdf"`
      );

      doc.pipe(res);

      // Header
      doc.fontSize(24).font("Helvetica-Bold").text("Mr Bubbles Express", { align: "center" });
      doc.fontSize(10).font("Helvetica").text("Laundry & Linen Specialist", { align: "center" });
      doc.moveDown(0.5);
      doc.fontSize(8).fillColor("#666").text("ISO 9001 & ISO 45001 Certified | Drogheda, Co. Louth", { align: "center" });
      doc.fillColor("#000");
      doc.moveDown(2);

      doc.fontSize(18).font("Helvetica-Bold").text("DAILY SCAN REPORT", { align: "center" });
      doc.moveDown(1);

      doc.moveTo(40, doc.y).lineTo(555, doc.y).stroke();
      doc.moveDown(1);

      doc.fontSize(12).font("Helvetica-Bold").text("Report Details");
      doc.moveDown(0.5);
      doc.fontSize(11).font("Helvetica");
      doc.text("Date: ", { continued: true }).font("Helvetica-Bold").text(displayDate);
      doc.font("Helvetica").text("Factory: ", { continued: true }).font("Helvetica-Bold").text(factoryName);
      doc.font("Helvetica").text("Total Scans: ", { continued: true }).font("Helvetica-Bold").text(String(scanEventsData.length));
      doc.moveDown(1);

      // Count IN vs OUT
      const inCount = scanEventsData.filter((e) => e.direction === "IN").length;
      const outCount = scanEventsData.filter((e) => e.direction === "OUT").length;
      doc.font("Helvetica").text("Scanned IN: ", { continued: true }).font("Helvetica-Bold").text(String(inCount));
      doc.font("Helvetica").text("Scanned OUT: ", { continued: true }).font("Helvetica-Bold").text(String(outCount));
      doc.moveDown(1.5);

      if (scanEventsData.length > 0) {
        doc.fontSize(12).font("Helvetica-Bold").text("Scanned Items");
        doc.moveDown(0.5);

        const tableTop = doc.y;
        const col1 = 40;
        const col2 = 55;
        const col3 = 195;
        const col4 = 270;
        const col5 = 300;
        const col6 = 355;
        const col7 = 430;

        doc.fontSize(7).font("Helvetica-Bold");
        doc.text("#", col1, tableTop);
        doc.text("Garment ID", col2, tableTop);
        doc.text("Type / Size", col3, tableTop);
        doc.text("Dir", col4, tableTop);
        doc.text("Location", col5, tableTop);
        doc.text("Scanned By", col6, tableTop);
        doc.text("Time", col7, tableTop);

        doc.moveDown(0.3);
        doc.moveTo(40, doc.y).lineTo(555, doc.y).stroke();
        doc.moveDown(0.3);

        doc.font("Helvetica").fontSize(6.5);
        let rowY = doc.y;
        const lineHeight = 12;

        for (let i = 0; i < scanEventsData.length; i++) {
          const event = scanEventsData[i];

          if (rowY > doc.page.height - 80) {
            doc.addPage();
            rowY = 50;
          }

          const garment = await storage.getGarment(event.garmentId);
          const displayId = garment?.garmentId || event.garmentId;
          const typeSize = garment ? `${garment.garmentType} / ${garment.size}` : "-";
          const scanTime = fmtDT(event.scannedAt);
          const scannerName = resolveScanner(event.userId);
          doc.text(String(i + 1), col1, rowY);
          doc.text(displayId, col2, rowY);
          doc.text(typeSize, col3, rowY);
          doc.text(event.direction, col4, rowY);
          doc.text(event.location, col5, rowY);
          doc.text(scannerName, col6, rowY);
          doc.text(scanTime, col7, rowY);

          rowY += lineHeight;
        }

        doc.y = rowY;
        doc.moveDown(1);
      } else {
        doc.fontSize(11).font("Helvetica").text("No scans recorded on this date.", { align: "center" });
        doc.moveDown(1);
      }

      // Footer
      doc.moveTo(50, doc.y).lineTo(545, doc.y).stroke();
      doc.moveDown(0.5);
      doc.fontSize(9).fillColor("#666").text(`Generated: ${new Date().toLocaleString()}`, { align: "center" });
      doc.text("Mr Bubbles Express | 086 270 9299 | info@mrbubblesexpress.com", { align: "center" });

      doc.end();
    } catch (error) {
      console.error("Error generating date report:", error);
      if (!res.headersSent) res.status(500).json({ message: "Failed to generate report" });
    }
  });

  app.get("/api/factories/:id/qr-codes", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) {
        return res.status(403).json({ message: "Only admins can download QR codes" });
      }

      const factory = await storage.getFactory(req.params.id);
      if (!factory) {
        return res.status(404).json({ message: "Factory not found" });
      }

      let garments = await storage.getGarments(req.params.id);

      // 70 x 38 mm thermal labels (?format=label[&mode=print][&since=ISO date])
      if (req.query.format === "label") {
        const since = req.query.since ? new Date(String(req.query.since)) : null;
        if (since && !isNaN(since.getTime())) {
          garments = garments.filter((g) => g.createdAt && new Date(g.createdAt) >= since);
        }
        if (garments.length === 0) {
          return res.status(404).json({ message: "No garments to print labels for" });
        }
        // Always the same order (…-001, …-002, …), so "from label 6 to 50" means the same labels every time
        garments = [...garments].sort((a, b) => a.garmentId.localeCompare(b.garmentId));
        const factoryLine = factory.name;
        return sendLabels(res,
          garments.map((g) => ({ garmentId: g.garmentId, garmentType: g.garmentType, size: g.size, colour: g.colour, factoryLine })),
          `${factory.code}_Labels_70x38mm_${garments.length}.pdf`,
          req.query.mode,
          req.query.dpi,
        );
      }

      // Create PDF document
      const doc = new PDFDocument({ size: "A4", margin: 30 });
      
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${factory.code}_Barcodes_${garments.length}_Garments.pdf"`);
      
      doc.pipe(res);

      const barcodeWidth = 220;
      const barcodeHeight = 55;
      const labelPadding = 8;
      const labelHeight = barcodeHeight + 75;
      const cellHeight = labelHeight + 12;
      const columns = 2;
      const startX = 30;
      const startY = 95;
      const columnWidth = 268;
      const pageHeight = doc.page.height;

      const generateBarcodeBuffer = (text: string): Buffer => {
        const canvas = createCanvas(barcodeWidth * 3, barcodeHeight * 3);
        JsBarcode(canvas, text, {
          format: "CODE128",
          width: 2,
          height: 80,
          displayValue: false,
          margin: 4,
          background: "#ffffff",
          lineColor: "#000000"
        });
        return canvas.toBuffer("image/png");
      };

      const addHeader = () => {
        doc.fontSize(16).font("Helvetica-Bold").text("Mr Bubbles Express", 30, 25, { align: "center" });
        doc.fontSize(8).font("Helvetica").text("Laundry & Linen Specialist | ISO 9001 & ISO 45001", { align: "center" });
        doc.moveDown(0.3);
        doc.fontSize(10).font("Helvetica-Bold").text(`${factory.name} (${factory.code}) - Barcodes`, { align: "center" });
        doc.moveTo(30, 75).lineTo(565, 75).stroke();
      };

      const addFooter = (pageNum: number, totalPages: number) => {
        doc.fontSize(7).fillColor("#666").text(
          `Page ${pageNum} of ${totalPages} | Generated: ${new Date().toLocaleString()} | Mr Bubbles Express | 086 270 9299`,
          30, pageHeight - 30, { align: "center", width: 535 }
        );
        doc.fillColor("#000");
      };

      const rowsPerPage = Math.floor((pageHeight - startY - 50) / cellHeight);
      const itemsPerPage = rowsPerPage * columns;
      const totalPages = Math.ceil(garments.length / itemsPerPage);

      addHeader();

      let currentPage = 1;
      let itemsOnCurrentPage = 0;
      let currentY = startY;

      for (let i = 0; i < garments.length; i++) {
        const garment = garments[i];
        const col = itemsOnCurrentPage % columns;
        const x = startX + (col * columnWidth);

        if (col === 0 && itemsOnCurrentPage > 0) {
          currentY += cellHeight;
        }

        if (currentY + cellHeight > pageHeight - 50) {
          addFooter(currentPage, totalPages);
          doc.addPage();
          currentPage++;
          addHeader();
          currentY = startY;
          itemsOnCurrentPage = 0;
        }

        const labelX = x + 5;
        const labelWidth = columnWidth - 10;
        doc.rect(labelX, currentY, labelWidth, labelHeight).stroke();

        doc.fontSize(8).font("Helvetica-Bold").text(
          `${factory.name} (${factory.code})`,
          labelX,
          currentY + labelPadding,
          { width: labelWidth, align: "center" }
        );

        const barcodeBuffer = generateBarcodeBuffer(garment.garmentId);
        doc.image(barcodeBuffer, labelX + (labelWidth - barcodeWidth) / 2, currentY + 20, {
          width: barcodeWidth,
          height: barcodeHeight,
        });

        doc.fontSize(7).font("Helvetica").text(
          garment.garmentId,
          labelX,
          currentY + 20 + barcodeHeight + 2,
          { width: labelWidth, align: "center" }
        );

        doc.fontSize(10).font("Helvetica-Bold").text(
          `${garment.garmentType.toUpperCase()} - SIZE: ${garment.size}`,
          labelX,
          currentY + labelHeight - 18,
          { width: labelWidth, align: "center" }
        );

        itemsOnCurrentPage++;
      }

      addFooter(currentPage, totalPages);

      doc.end();
    } catch (error) {
      console.error("Error generating barcode list:", error);
      if (!res.headersSent) res.status(500).json({ message: "Failed to generate barcode list" });
    }
  });

  // Barcode PDF for garments in a specific batch
  app.get("/api/batches/:id/barcodes", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      const batch = await storage.getBatch(req.params.id as string);
      if (!batch) return res.status(404).json({ message: "Batch not found" });
      if (req.isFactorySession && batch.factoryId !== req.factoryId) {
        return res.status(403).json({ message: "Access denied" });
      }

      const factory = await storage.getFactory(batch.factoryId);
      const scanEventsData = await storage.getScanEventsByBatchId(batch.id);

      const garmentsList: { garmentId: string; garmentType: string; size: string; colour?: string | null }[] = [];
      const seen = new Set<string>();
      for (const ev of scanEventsData) {
        if (seen.has(ev.garmentId)) continue;
        seen.add(ev.garmentId);
        const g = await storage.getGarment(ev.garmentId);
        if (g) garmentsList.push({ garmentId: g.garmentId, garmentType: g.garmentType, size: g.size, colour: g.colour });
      }

      if (req.query.format === "label") {
        if (garmentsList.length === 0) {
          return res.status(404).json({ message: "This batch has no garments" });
        }
        const factoryLine = factory?.name || "Unknown";
        return sendLabels(res,
          garmentsList.map((g) => ({ ...g, factoryLine })),
          `${batch.batchNumber}_Labels_70x38mm.pdf`,
          req.query.mode,
          req.query.dpi,
        );
      }

      const title = `${factory?.name || "Unknown"} (${factory?.code || "N/A"}) — Batch ${batch.batchNumber}`;
      const filename = `${batch.batchNumber}_Barcodes.pdf`;

      generateBarcodePdf(res, garmentsList, title, filename);
    } catch (error) {
      console.error("Error generating batch barcodes:", error);
      if (!res.headersSent) res.status(500).json({ message: "Failed to generate barcodes" });
    }
  });

  // Barcode PDF for garments scanned on a specific date
  // What was handled on one day, grouped by garment type and colour, IN and OUT
  // separately (each garment counted once per direction and location)
  app.get("/api/scan-dates/:date/summary", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      const date = req.params.date as string;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ message: "Invalid date format" });
      }
      let factoryId: string | undefined;
      if (req.isAdminSession) {
        factoryId = typeof req.query.factory === "string" && req.query.factory !== "all" ? req.query.factory : undefined;
      } else if (req.isFactorySession) {
        factoryId = req.factoryId;
      }

      const [events, garmentRows] = await Promise.all([
        storage.getScanEventsByDate(date, factoryId),
        storage.getGarments(factoryId),
      ]);
      const garmentById = new Map(garmentRows.map((g) => [g.id, g]));

      type Group = {
        type: string;
        colour: string | null;
        total: number;
        sizes: Record<string, number>;
        garments: { garmentId: string; size: string; status: string; blocked: boolean }[];
      };
      type Section = { location: string; direction: string; total: number; groups: Group[] };
      const sections = new Map<string, Section>();
      const seen = new Set<string>();
      const inAtLaundry = new Set<string>();

      for (const ev of events) {
        const g = garmentById.get(ev.garmentId);
        if (!g) continue;
        const key = `${ev.location}:${ev.direction}`;
        if (seen.has(`${key}:${g.id}`)) continue;
        seen.add(`${key}:${g.id}`);
        if (ev.location === "laundry" && ev.direction === "IN") inAtLaundry.add(g.id);

        let section = sections.get(key);
        if (!section) {
          section = { location: ev.location, direction: ev.direction, total: 0, groups: [] };
          sections.set(key, section);
        }
        let group = section.groups.find((x) => x.type === g.garmentType && x.colour === (g.colour ?? null));
        if (!group) {
          group = { type: g.garmentType, colour: g.colour ?? null, total: 0, sizes: {}, garments: [] };
          section.groups.push(group);
        }
        group.total++;
        group.sizes[g.size] = (group.sizes[g.size] || 0) + 1;
        group.garments.push({ garmentId: g.garmentId, size: g.size, status: g.status, blocked: !!g.blockedAt });
        section.total++;
      }

      const order = ["laundry:IN", "laundry:OUT", "factory:OUT", "factory:IN"];
      const result = Array.from(sections.entries())
        .sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]))
        .map(([, s]) => {
          s.groups.sort((a, b) => b.total - a.total || a.type.localeCompare(b.type));
          for (const gr of s.groups) gr.garments.sort((a, b) => a.garmentId.localeCompare(b.garmentId, undefined, { numeric: true }));
          return s;
        });

      // Of the garments received at the laundry that day, how many are still there now
      const stillAtLaundry = Array.from(inAtLaundry).filter((id) => garmentById.get(id)?.status === "at_laundry").length;

      res.setHeader("Cache-Control", "no-store");
      res.json({ date, sections: result, receivedAtLaundry: inAtLaundry.size, stillAtLaundry });
    } catch (error) {
      console.error("Error building day summary:", error);
      res.status(500).json({ message: "Failed to build the summary" });
    }
  });

  app.get("/api/scan-dates/:date/barcodes", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      const date = req.params.date as string;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ message: "Invalid date format" });
      }

      let factoryId: string | undefined;
      if (req.isAdminSession) {
        factoryId = req.query.factory as string | undefined;
      } else if (req.isFactorySession) {
        factoryId = req.factoryId;
      }

      const scanEventsData = await storage.getScanEventsByDate(date, factoryId);
      const factoryName = factoryId
        ? (await storage.getFactory(factoryId))?.name || "Unknown"
        : "All Factories";

      const garmentsList: { garmentId: string; garmentType: string; size: string; colour?: string | null }[] = [];
      const seen = new Set<string>();
      for (const ev of scanEventsData) {
        if (seen.has(ev.garmentId)) continue;
        seen.add(ev.garmentId);
        const g = await storage.getGarment(ev.garmentId);
        if (g) garmentsList.push({ garmentId: g.garmentId, garmentType: g.garmentType, size: g.size, colour: g.colour });
      }

      if (req.query.format === "label") {
        if (garmentsList.length === 0) {
          return res.status(404).json({ message: "No garments were scanned on this date" });
        }
        // Each label shows the garment's own factory
        const factoryLines = new Map<string, string>();
        const items = [];
        for (const item of garmentsList) {
          const g = await storage.getGarmentByGarmentId(item.garmentId);
          const fid = g?.factoryId || factoryId;
          let line = fid ? factoryLines.get(fid) : undefined;
          if (!line) {
            const f = fid ? await storage.getFactory(fid) : undefined;
            line = f ? f.name : factoryName;
            if (fid) factoryLines.set(fid, line);
          }
          items.push({ ...item, factoryLine: line });
        }
        return sendLabels(res, items, `Labels_70x38mm_${date}.pdf`, req.query.mode, req.query.dpi);
      }

      const title = `${factoryName} — Scans ${date}`;
      const filename = `Barcodes_${date}.pdf`;

      generateBarcodePdf(res, garmentsList, title, filename);
    } catch (error) {
      console.error("Error generating date barcodes:", error);
      if (!res.headersSent) res.status(500).json({ message: "Failed to generate barcodes" });
    }
  });

  // ========== INVOICE ROUTES ==========

  // List invoices
  app.get("/api/invoices", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) return res.status(403).json({ message: "Admin only" });
      const factoryId = req.query.factory as string | undefined;
      const list = await storage.getInvoices(factoryId);
      res.json(list);
    } catch (error) {
      console.error("Error fetching invoices:", error);
      res.status(500).json({ message: "Failed to fetch invoices" });
    }
  });

  // Get single invoice with lines
  app.get("/api/invoices/:id", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) return res.status(403).json({ message: "Admin only" });
      const invoice = await storage.getInvoice(req.params.id);
      if (!invoice) return res.status(404).json({ message: "Invoice not found" });
      const lines = await storage.getInvoiceLines(invoice.id);
      const factory = await storage.getFactory(invoice.factoryId);
      res.json({ ...invoice, lines, factoryName: factory?.name || "Unknown" });
    } catch (error) {
      console.error("Error fetching invoice:", error);
      res.status(500).json({ message: "Failed to fetch invoice" });
    }
  });

  // Create invoice from batch IDs
  app.post("/api/invoices", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) return res.status(403).json({ message: "Admin only" });

      const { factoryId, batchIds, customerName, customerAddress, deliveryAddress, unitPrice, taxRate, notes } = req.body;

      if (!factoryId || !batchIds || !Array.isArray(batchIds) || batchIds.length === 0) {
        return res.status(400).json({ message: "factoryId and batchIds are required" });
      }

      const factory = await storage.getFactory(factoryId);
      if (!factory) return res.status(404).json({ message: "Factory not found" });

      const priceInCents = Math.round((unitPrice ?? 0.80) * 100);
      const tax = parseFloat(taxRate ?? "13.5");

      const lines: { invoiceId: string; batchId: string; description: string; quantity: number; unitPrice: number; amount: number }[] = [];

      for (const batchId of batchIds) {
        const batch = await storage.getBatch(batchId);
        if (!batch || batch.factoryId !== factoryId) continue;
        const batchDate = batch.createdAt
          ? new Date(batch.createdAt).toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" })
          : "Unknown";
        const desc = `${batchDate} - GARMENTS`;
        const qty = batch.totalItems;
        const amt = qty * priceInCents;
        lines.push({
          invoiceId: "",
          batchId: batch.id,
          description: desc,
          quantity: qty,
          unitPrice: priceInCents,
          amount: amt,
        });
      }

      const subtotalCents = lines.reduce((sum, l) => sum + l.amount, 0);
      const taxAmountCents = Math.round(subtotalCents * (tax / 100));
      const totalCents = subtotalCents + taxAmountCents;

      const invoiceNumber = await storage.getNextInvoiceNumber();
      const invoiceDate = new Date();
      const dueDate = new Date();
      dueDate.setDate(dueDate.getDate() + 14);

      const invoice = await storage.createInvoice(
        {
          invoiceNumber,
          factoryId,
          invoiceDate,
          dueDate,
          customerName: customerName || factory.name,
          customerAddress: customerAddress || factory.location || "",
          deliveryAddress: deliveryAddress || "",
          subtotal: subtotalCents,
          taxRate: String(tax),
          taxAmount: taxAmountCents,
          total: totalCents,
          notes: notes || null,
        },
        lines
      );

      const savedLines = await storage.getInvoiceLines(invoice.id);
      res.json({ ...invoice, lines: savedLines });
    } catch (error) {
      console.error("Error creating invoice:", error);
      res.status(500).json({ message: "Failed to create invoice" });
    }
  });

  // Update invoice (manual edits)
  app.put("/api/invoices/:id", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) return res.status(403).json({ message: "Admin only" });

      const { customerName, customerAddress, deliveryAddress, invoiceDate, dueDate, taxRate, notes, lines } = req.body;

      let processedLines: { invoiceId: string; batchId: string | null; description: string; quantity: number; unitPrice: number; amount: number }[] | undefined;
      if (lines && Array.isArray(lines)) {
        const tax = parseFloat(taxRate ?? "13.5");
        let subtotalCents = 0;
        processedLines = lines.map((l: any) => {
          const qty = parseInt(l.quantity, 10) || 0;
          const parsedPrice = parseFloat(l.unitPrice);
          const up = Number.isFinite(parsedPrice) ? Math.round(parsedPrice * 100) : 80;
          const amt = qty * up;
          subtotalCents += amt;
          return {
            invoiceId: req.params.id,
            batchId: l.batchId || null,
            description: l.description,
            quantity: qty,
            unitPrice: up,
            amount: amt,
          };
        });
        const taxAmountCents = Math.round(subtotalCents * (tax / 100));
        const totalCents = subtotalCents + taxAmountCents;

        const updated = await storage.updateInvoice(
          req.params.id,
          {
            customerName,
            customerAddress,
            deliveryAddress,
            invoiceDate: invoiceDate ? new Date(invoiceDate) : undefined,
            dueDate: dueDate ? new Date(dueDate) : undefined,
            taxRate: String(tax),
            notes,
            subtotal: subtotalCents,
            taxAmount: taxAmountCents,
            total: totalCents,
          },
          processedLines
        );
        if (!updated) return res.status(404).json({ message: "Invoice not found" });
        const savedLines = await storage.getInvoiceLines(updated.id);
        return res.json({ ...updated, lines: savedLines });
      }

      const updated = await storage.updateInvoice(req.params.id, {
        customerName,
        customerAddress,
        deliveryAddress,
        invoiceDate: invoiceDate ? new Date(invoiceDate) : undefined,
        dueDate: dueDate ? new Date(dueDate) : undefined,
        taxRate,
        notes,
      });
      if (!updated) return res.status(404).json({ message: "Invoice not found" });
      const savedLines = await storage.getInvoiceLines(updated.id);
      res.json({ ...updated, lines: savedLines });
    } catch (error) {
      console.error("Error updating invoice:", error);
      res.status(500).json({ message: "Failed to update invoice" });
    }
  });

  // Delete invoice
  app.delete("/api/invoices/:id", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) return res.status(403).json({ message: "Admin only" });
      await storage.deleteInvoice(req.params.id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting invoice:", error);
      res.status(500).json({ message: "Failed to delete invoice" });
    }
  });

  // Generate invoice PDF
  app.get("/api/invoices/:id/pdf", isAuthenticatedOrFactory, async (req: any, res) => {
    try {
      if (!req.isAdminSession) return res.status(403).json({ message: "Admin only" });

      const invoice = await storage.getInvoice(req.params.id);
      if (!invoice) return res.status(404).json({ message: "Invoice not found" });
      const lines = await storage.getInvoiceLines(invoice.id);
      const factory = await storage.getFactory(invoice.factoryId);

      const doc = new PDFDocument({ size: "A4", margin: 50 });
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${invoice.invoiceNumber}.pdf"`);
      doc.pipe(res);

      const fmt = (cents: number) => (cents / 100).toFixed(2);
      const fmtDate = (d: Date | string | null) => {
        if (!d) return "-";
        const dt = typeof d === "string" ? new Date(d) : d;
        return dt.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
      };

      // ---- PAYMENT ADVICE SLIP ----
      doc.rect(50, 50, 495, 130).lineWidth(0.5).stroke("#999");
      doc.fontSize(10).font("Helvetica-Bold").fillColor("#333").text("PAYMENT ADVICE", 60, 60);
      doc.fontSize(8).font("Helvetica").fillColor("#555");
      doc.text("To: Mr. Bubbles Express Ltd", 60, 78);
      doc.text("Unit 5c Aston Green Aston Village", 60, 90);
      doc.text("DROGHEDA LOUTH", 60, 102);
      doc.text("IRELAND", 60, 114);

      doc.font("Helvetica-Bold").text("Customer", 320, 60);
      doc.font("Helvetica").text(invoice.customerName, 320, 72);
      doc.font("Helvetica-Bold").text("Invoice Number", 320, 90);
      doc.font("Helvetica").text(invoice.invoiceNumber, 320, 102);
      doc.font("Helvetica-Bold").text("Amount Due", 320, 118);
      doc.font("Helvetica").text(`€${fmt(invoice.total)}`, 320, 130);
      doc.font("Helvetica-Bold").text("Due Date", 320, 146);
      doc.font("Helvetica").text(fmtDate(invoice.dueDate), 320, 158);

      doc.fontSize(6).fillColor("#888").text(
        "Company Registration No: 3953796RH. Registered Office: Unit 5c Aston Green Aston Village, Drogheda, Louth, Ireland.",
        60, 185, { width: 480, align: "center" }
      );

      // ---- MAIN INVOICE ----
      const invoiceY = 210;
      doc.fontSize(20).font("Helvetica-Bold").fillColor("#000").text("INVOICE", 50, invoiceY);
      doc.moveTo(50, invoiceY + 25).lineTo(545, invoiceY + 25).lineWidth(1).stroke("#000");

      // Customer + Company columns
      const colY = invoiceY + 35;
      doc.fontSize(10).font("Helvetica-Bold").fillColor("#000").text(invoice.customerName, 50, colY);
      doc.fontSize(8).font("Helvetica").fillColor("#555");

      doc.font("Helvetica-Bold").text("Invoice Date", 320, colY);
      doc.font("Helvetica").text(fmtDate(invoice.invoiceDate), 420, colY);
      doc.font("Helvetica-Bold").text("Invoice Number", 320, colY + 16);
      doc.font("Helvetica").text(invoice.invoiceNumber, 420, colY + 16);

      doc.fontSize(8).font("Helvetica").fillColor("#555");
      doc.text("Mr. Bubbles Express Ltd", 50, colY + 20);
      doc.text("Unit 5c Aston Green Aston Village", 50, colY + 32);
      doc.text("DROGHEDA LOUTH", 50, colY + 44);
      doc.text("IRELAND", 50, colY + 56);

      if (invoice.deliveryAddress) {
        doc.font("Helvetica-Bold").text("Delivery Address", 320, colY + 40);
        const addrLines = invoice.deliveryAddress.split("\n");
        let addrY = colY + 52;
        doc.font("Helvetica");
        for (const al of addrLines) {
          doc.text(al, 320, addrY);
          addrY += 12;
        }
      }

      // Line items table
      const tableY = colY + 80;
      const colWidths = { desc: 200, qty: 65, price: 65, tax: 55, amount: 80 };
      const tableX = 50;

      doc.rect(tableX, tableY, 495, 18).fill("#333");
      doc.fontSize(8).font("Helvetica-Bold").fillColor("#fff");
      doc.text("Description", tableX + 5, tableY + 5);
      doc.text("Quantity", tableX + colWidths.desc + 5, tableY + 5, { width: colWidths.qty, align: "right" });
      doc.text("Unit Price", tableX + colWidths.desc + colWidths.qty + 5, tableY + 5, { width: colWidths.price, align: "right" });
      doc.text("Tax", tableX + colWidths.desc + colWidths.qty + colWidths.price + 5, tableY + 5, { width: colWidths.tax, align: "right" });
      doc.text("Amount EUR", tableX + colWidths.desc + colWidths.qty + colWidths.price + colWidths.tax + 5, tableY + 5, { width: colWidths.amount, align: "right" });

      let rowY = tableY + 18;
      const rowH = 20;

      for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        if (i % 2 === 0) {
          doc.rect(tableX, rowY, 495, rowH).fill("#f9f9f9");
        }
        doc.fontSize(8).font("Helvetica").fillColor("#000");
        doc.text(l.description, tableX + 5, rowY + 6);
        doc.text(String(l.quantity), tableX + colWidths.desc + 5, rowY + 6, { width: colWidths.qty, align: "right" });
        doc.text(fmt(l.unitPrice), tableX + colWidths.desc + colWidths.qty + 5, rowY + 6, { width: colWidths.price, align: "right" });
        doc.text(`${invoice.taxRate}%`, tableX + colWidths.desc + colWidths.qty + colWidths.price + 5, rowY + 6, { width: colWidths.tax, align: "right" });
        doc.text(fmt(l.amount), tableX + colWidths.desc + colWidths.qty + colWidths.price + colWidths.tax + 5, rowY + 6, { width: colWidths.amount, align: "right" });
        rowY += rowH;
      }

      // Totals
      rowY += 10;
      doc.moveTo(tableX + 320, rowY).lineTo(tableX + 495, rowY).stroke("#ccc");
      rowY += 8;

      doc.fontSize(9).font("Helvetica");
      doc.text("Subtotal", tableX + 320, rowY);
      doc.text(`€${fmt(invoice.subtotal)}`, tableX + 415, rowY, { width: colWidths.amount, align: "right" });
      rowY += 16;
      doc.text(`TOTAL SALES ${invoice.taxRate}%`, tableX + 320, rowY);
      doc.text(`€${fmt(invoice.taxAmount)}`, tableX + 415, rowY, { width: colWidths.amount, align: "right" });
      rowY += 20;
      doc.fontSize(12).font("Helvetica-Bold");
      doc.text("TOTAL EUR", tableX + 320, rowY);
      doc.text(`€${fmt(invoice.total)}`, tableX + 415, rowY, { width: colWidths.amount, align: "right" });
      rowY += 20;
      doc.fontSize(9).font("Helvetica").fillColor("#555");
      doc.text(`Due Date: ${fmtDate(invoice.dueDate)}`, tableX + 320, rowY);

      if (invoice.notes) {
        rowY += 30;
        doc.fontSize(8).font("Helvetica-Bold").fillColor("#000").text("Notes:", tableX, rowY);
        doc.font("Helvetica").fillColor("#555").text(invoice.notes, tableX, rowY + 12, { width: 400 });
      }

      // Footer
      const footerY = doc.page.height - 50;
      doc.fontSize(7).fillColor("#999").text(
        "Mr Bubbles Express | 086 270 9299 | info@mrbubblesexpress.com",
        50, footerY, { width: 495, align: "center" }
      );

      doc.end();
    } catch (error) {
      console.error("Error generating invoice PDF:", error);
      if (!res.headersSent) res.status(500).json({ message: "Failed to generate invoice PDF" });
    }
  });

  return httpServer;
}

function generateBarcodePdf(
  res: any,
  garments: { garmentId: string; garmentType: string; size: string }[],
  title: string,
  filename: string,
) {
  const doc = new PDFDocument({ size: "A4", margin: 30 });

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${filename}"`);

  doc.pipe(res);

  const barcodeWidth = 220;
  const barcodeHeight = 55;
  const labelPadding = 8;
  const labelHeight = barcodeHeight + 75;
  const cellHeight = labelHeight + 12;
  const columns = 2;
  const startX = 30;
  const startY = 95;
  const columnWidth = 268;
  const pageHeight = doc.page.height;

  const genBarcode = (text: string): Buffer => {
    const canvas = createCanvas(barcodeWidth * 3, barcodeHeight * 3);
    JsBarcode(canvas, text, {
      format: "CODE128",
      width: 2,
      height: 80,
      displayValue: false,
      margin: 4,
      background: "#ffffff",
      lineColor: "#000000",
    });
    return canvas.toBuffer("image/png");
  };

  const addHeader = () => {
    doc.fontSize(16).font("Helvetica-Bold").text("Mr Bubbles Express", 30, 25, { align: "center" });
    doc.fontSize(8).font("Helvetica").text("Laundry & Linen Specialist | ISO 9001 & ISO 45001", { align: "center" });
    doc.moveDown(0.3);
    doc.fontSize(10).font("Helvetica-Bold").text(`${title} — ${garments.length} Garment(s)`, { align: "center" });
    doc.moveTo(30, 75).lineTo(565, 75).stroke();
  };

  const addFooter = (pageNum: number, totalPages: number) => {
    doc.fontSize(7).fillColor("#666").text(
      `Page ${pageNum} of ${totalPages} | Generated: ${new Date().toLocaleString()} | Mr Bubbles Express | 086 270 9299`,
      30, pageHeight - 30, { align: "center", width: 535 },
    );
    doc.fillColor("#000");
  };

  if (garments.length === 0) {
    addHeader();
    doc.moveDown(4);
    doc.fontSize(14).font("Helvetica").text("No garments found.", { align: "center" });
    doc.end();
    return;
  }

  const rowsPerPage = Math.floor((pageHeight - startY - 50) / cellHeight);
  const itemsPerPage = rowsPerPage * columns;
  const totalPages = Math.ceil(garments.length / itemsPerPage);

  addHeader();

  let currentPage = 1;
  let itemsOnCurrentPage = 0;
  let currentY = startY;

  for (let i = 0; i < garments.length; i++) {
    const garment = garments[i];
    const col = itemsOnCurrentPage % columns;
    const x = startX + col * columnWidth;

    if (col === 0 && itemsOnCurrentPage > 0) {
      currentY += cellHeight;
    }

    if (currentY + cellHeight > pageHeight - 50) {
      addFooter(currentPage, totalPages);
      doc.addPage();
      currentPage++;
      addHeader();
      currentY = startY;
      itemsOnCurrentPage = 0;
    }

    const labelX = x + 5;
    const labelWidth = columnWidth - 10;
    doc.rect(labelX, currentY, labelWidth, labelHeight).stroke();

    doc.fontSize(8).font("Helvetica-Bold").text(
      title.split(" — ")[0],
      labelX,
      currentY + labelPadding,
      { width: labelWidth, align: "center" },
    );

    const buf = genBarcode(garment.garmentId);
    doc.image(buf, labelX + (labelWidth - barcodeWidth) / 2, currentY + 20, {
      width: barcodeWidth,
      height: barcodeHeight,
    });

    doc.fontSize(7).font("Helvetica").text(
      garment.garmentId,
      labelX,
      currentY + 20 + barcodeHeight + 2,
      { width: labelWidth, align: "center" },
    );

    doc.fontSize(10).font("Helvetica-Bold").text(
      `${garment.garmentType.toUpperCase()} - SIZE: ${garment.size}`,
      labelX,
      currentY + labelHeight - 18,
      { width: labelWidth, align: "center" },
    );

    itemsOnCurrentPage++;
  }

  addFooter(currentPage, totalPages);
  doc.end();
}
