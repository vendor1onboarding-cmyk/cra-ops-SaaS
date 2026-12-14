import { supabase } from "../api/supabaseClient";
import { calculateDistanceWithFallback } from "./roadDistance";
import { toUTCISOString } from "./time";

/**
 * TravelLogService - Safe, isolated service for travel log operations
 * 
 * CRITICAL: This service is designed to NEVER block the calling flow.
 * All methods use try/catch with silent failure to prevent disruption
 * to primary business operations (e.g., ATM loads).
 * 
 * ENHANCED: Now uses road-based distance calculation (OSRM) with fallback to air distance.
 */

// Travel context: who initiated the travel session
export enum TravelContext {
  ATM = "ATM_TRAVEL",
  MANUAL = "MANUAL_TRAVEL",
}

const CONTEXT_STORAGE_KEY = "sruthi_travel_context";
const PENDING_ACTIONS_KEY = "sruthi_travel_pending_actions";

interface GPSCoordinates {
  lat: number;
  lng: number;
}

export interface HangingTravelCompletionResult {
  total: number;
  completed: number;
  incomplete: number;
  failed: number;
}

function parseGPSCoordinates(lat: unknown, lng: unknown): GPSCoordinates | null {
  if (lat === null || lat === undefined || lng === null || lng === undefined) return null;
  const parsedLat = Number(lat);
  const parsedLng = Number(lng);
  if (!Number.isFinite(parsedLat) || !Number.isFinite(parsedLng) ||
      parsedLat < -90 || parsedLat > 90 || parsedLng < -180 || parsedLng > 180) {
    return null;
  }
  return { lat: parsedLat, lng: parsedLng };
}

interface TravelLogServiceOptions {
  assignmentId: number;
  custodianId: string;
  vehicleType?: string;
  ratePerKm?: number;
  odometerStart?: string;
  odometerEnd?: string;
  startTime?: string;
  context?: TravelContext; // Who initiated this travel
  gps?: GPSCoordinates;
}

interface PendingTravelAction {
  id: string;
  kind: "checkpoint" | "end-of-day";
  createdAt: string;
  assignmentId: number;
  custodianId: string;
  vehicleType?: string;
  context?: TravelContext;
  gps?: GPSCoordinates;
}

interface TravelActionResult {
  success: boolean;
  travelId: number | null;
}

class TravelLogService {
  private readonly pendingRuns = new Map<string, Promise<void>>();
  private readonly actionResults = new Map<string, TravelActionResult>();

  private notifyTravelStateChanged(): void {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("travel-log-session-changed"));
    }
  }

  private readPendingActions(): PendingTravelAction[] {
    try {
      const stored = localStorage.getItem(PENDING_ACTIONS_KEY);
      const parsed = stored ? JSON.parse(stored) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      console.warn("[TravelLog] Failed to read pending actions:", error);
      return [];
    }
  }

  private writePendingActions(actions: PendingTravelAction[]): boolean {
    try {
      localStorage.setItem(PENDING_ACTIONS_KEY, JSON.stringify(actions));
      return true;
    } catch (error) {
      console.warn("[TravelLog] Failed to persist pending actions:", error);
      return false;
    }
  }

  private createActionId(): string {
    return typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  private async getActiveTravel(custodianId: string) {
    return await supabase
      .from("travel_logs")
      .select("id, assignment_id, start_time, gps_start_lat, gps_start_lng")
      .eq("custodian_id", custodianId)
      .eq("status", "in_progress")
      .order("start_time", { ascending: false })
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();
  }

  private async executePendingAction(action: PendingTravelAction): Promise<TravelActionResult> {
    const { data: activeTravel, error: activeError } = await this.getActiveTravel(action.custodianId);
    if (activeError) {
      console.warn("[TravelLog] Could not verify active travel before retry:", activeError);
      return { success: false, travelId: null };
    }

    if (action.kind === "end-of-day") {
      if (!activeTravel) return { success: true, travelId: null };

      let { data: firstTravel, error: firstTravelError } = await supabase
        .from("travel_logs")
        .select("gps_start_lat, gps_start_lng")
        .eq("assignment_id", action.assignmentId)
        .eq("custodian_id", action.custodianId)
        .order("start_time", { ascending: true })
        .limit(1)
        .maybeSingle();

      if (!firstTravel && !firstTravelError && activeTravel.assignment_id !== action.assignmentId) {
        const fallback = await supabase
          .from("travel_logs")
          .select("gps_start_lat, gps_start_lng")
          .eq("assignment_id", activeTravel.assignment_id)
          .eq("custodian_id", action.custodianId)
          .order("start_time", { ascending: true })
          .limit(1)
          .maybeSingle();
        firstTravel = fallback.data;
        firstTravelError = fallback.error;
      }

      if (firstTravelError || !firstTravel ||
          typeof firstTravel.gps_start_lat !== "number" ||
          typeof firstTravel.gps_start_lng !== "number") {
        if (firstTravelError) console.warn("[TravelLog] Failed to load start-of-day GPS:", firstTravelError);
        return { success: false, travelId: null };
      }

      return {
        success: await this.endTravelAtCoordinates(
          action.custodianId,
          { lat: firstTravel.gps_start_lat, lng: firstTravel.gps_start_lng },
          { allowZeroDistance: true, endTime: action.createdAt }
        ),
        travelId: null,
      };
    }

    if (activeTravel) {
      const activeStart = Date.parse(activeTravel.start_time);
      const actionTime = Date.parse(action.createdAt);
      if (activeTravel.assignment_id === action.assignmentId &&
          Number.isFinite(activeStart) && activeStart === actionTime) {
        return { success: true, travelId: activeTravel.id };
      }

      if (action.gps && typeof activeTravel.gps_start_lat === "number" &&
          typeof activeTravel.gps_start_lng === "number") {
        const lat1 = activeTravel.gps_start_lat * Math.PI / 180;
        const lat2 = action.gps.lat * Math.PI / 180;
        const dLat = lat2 - lat1;
        const dLng = (action.gps.lng - activeTravel.gps_start_lng) * Math.PI / 180;
        const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
        const straightLineKm = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        if (straightLineKm < 0.05) return { success: true, travelId: activeTravel.id };
      }

      const travelId = await this.endAndStartTravel(action.custodianId, {
        assignmentId: action.assignmentId,
        custodianId: action.custodianId,
        vehicleType: action.vehicleType,
        context: action.context,
        gps: action.gps,
        startTime: action.createdAt,
      });
      return { success: travelId !== null, travelId };
    }

    const travelId = await this.startTravel({
      assignmentId: action.assignmentId,
      custodianId: action.custodianId,
      vehicleType: action.vehicleType,
      context: action.context,
      gps: action.gps,
      startTime: action.createdAt,
    });
    return { success: travelId !== null, travelId };
  }

  private async drainPendingActions(custodianId: string): Promise<void> {
    while (true) {
      const pending = this.readPendingActions().find(action => action.custodianId === custodianId);
      if (!pending) return;

      const result = await this.executePendingAction(pending);
      if (!result.success) return;

      this.actionResults.set(pending.id, result);
      const remaining = this.readPendingActions().filter(action => action.id !== pending.id);
      if (!this.writePendingActions(remaining)) return;
    }
  }

  async resumePendingActions(custodianId: string): Promise<void> {
    const existingRun = this.pendingRuns.get(custodianId);
    if (existingRun) return existingRun;

    const run = this.drainPendingActions(custodianId);
    this.pendingRuns.set(custodianId, run);
    try {
      await run;
    } finally {
      this.pendingRuns.delete(custodianId);
    }
  }

  private async enqueueAndProcess(action: PendingTravelAction): Promise<TravelActionResult> {
    const pending = this.readPendingActions();
    if (!this.writePendingActions([...pending, action])) {
      return this.executePendingAction(action);
    }

    if (action.kind === "checkpoint" && !action.gps) {
      action.gps = await this.getGPS() || undefined;
      if (action.gps) {
        const withLocation = this.readPendingActions().map(item =>
          item.id === action.id ? action : item
        );
        this.writePendingActions(withLocation);
      }
    }

    await this.resumePendingActions(action.custodianId);
    if (this.readPendingActions().some(item => item.id === action.id)) {
      await this.resumePendingActions(action.custodianId);
    }
    const result = this.actionResults.get(action.id) || { success: false, travelId: null };
    this.actionResults.delete(action.id);
    return result;
  }

  /**
   * Get the current travel context (ATM vs MANUAL)
   */
  getTravelContext(): TravelContext | null {
    try {
      const stored = localStorage.getItem(CONTEXT_STORAGE_KEY);
      return stored as TravelContext | null;
    } catch {
      return null;
    }
  }

  /**
   * Set the travel context
   */
  private setTravelContext(context: TravelContext | null): void {
    try {
      if (context) {
        localStorage.setItem(CONTEXT_STORAGE_KEY, context);
      } else {
        localStorage.removeItem(CONTEXT_STORAGE_KEY);
      }
    } catch (error) {
      console.warn("[TravelLog] Failed to set context:", error);
    }
  }

  /**
   * Check if there's an active travel session for the given custodian
   * Returns true if active, false otherwise (or on error)
   */
  async hasActiveTravel(custodianId: string, _assignmentId?: number): Promise<boolean> {
    try {
      const { data, error } = await this.getActiveTravel(custodianId);
      if (error) {
        console.warn("[TravelLog] Failed to check active travel:", error);
        return true;
      }
      return !!data;
    } catch (error) {
      console.warn("[TravelLog] Failed to check active travel:", error);
      return true;
    }
  }

  /**
   * Get GPS coordinates (best-effort)
   * Returns null on failure instead of throwing
   */
  private async getGPS(): Promise<GPSCoordinates | null> {
    try {
      return await new Promise<GPSCoordinates>((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(
          (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude }),
          () => reject(new Error("GPS unavailable")),
          { enableHighAccuracy: true, timeout: 10000 }
        );
      });
    } catch (error) {
      console.warn("[TravelLog] GPS acquisition failed:", error);
      return null;
    }
  }

  /**
   * Get vehicle rate from database (best-effort)
   */
  private async getVehicleRate(vehicleType: string): Promise<number> {
    try {
      const { data } = await supabase
        .from("vehicle_rates")
        .select("rate_per_km")
        .eq("vehicle_type", vehicleType)
        .maybeSingle();

      return data?.rate_per_km || 0;
    } catch (error) {
      console.warn("[TravelLog] Failed to get vehicle rate:", error);
      return 0;
    }
  }

  /**
   * Start a new travel log session
   * SAFE: Returns null on any failure without throwing
   */
  async startTravel(options: TravelLogServiceOptions): Promise<number | null> {
    try {
      const {
        assignmentId,
        custodianId,
        vehicleType = "bike",
        ratePerKm,
        odometerStart,
        context = TravelContext.MANUAL, // Default to manual if not specified
      } = options;

      // Check for existing active travel for this assignment
      const hasActive = await this.hasActiveTravel(custodianId, assignmentId);
      if (hasActive) {
        console.warn("[TravelLog] Active travel already exists for this assignment, skipping start");
        return null;
      }

      // Get GPS (best-effort)
      const gps = options.gps || await this.getGPS();
      if (!gps) {
        console.warn("[TravelLog] Cannot start travel without GPS");
        return null;
      }

      // Get rate if not provided
      const rate = ratePerKm ?? (await this.getVehicleRate(vehicleType));

      const nowUTC = toUTCISOString();

      const { data, error } = await supabase
        .from("travel_logs")
        .insert({
          assignment_id: assignmentId,
          custodian_id: custodianId,
          start_time: options.startTime || nowUTC,
          gps_start_lat: gps.lat,
          gps_start_lng: gps.lng,
          odometer_start: odometerStart || null,
          status: "in_progress",
          vehicle_type: vehicleType,
          rate_per_km: rate,
        })
        .select("id")
        .single();

      if (error) {
        console.warn("[TravelLog] Failed to insert travel start:", error);
        return null;
      }
      if (!data) return null;

      this.setTravelContext(context);
      this.notifyTravelStateChanged();
      console.log("[TravelLog] Travel started successfully:", data.id);
      return data.id;
    } catch (error) {
      console.warn("[TravelLog] Start travel failed:", error);
      return null;
    }
  }

  /**
   * End the most recent active travel log session
   * SAFE: Returns false on any failure without throwing
   */
  async endTravel(
    custodianId: string,
    assignmentId?: number,
    options?: { odometerEnd?: string; endGps?: GPSCoordinates; endTime?: string }
  ): Promise<boolean> {
    try {
      // Find the custodian's active travel session. Travel chains may cross assignments.
      let query = supabase
        .from("travel_logs")
        .select("*")
        .eq("custodian_id", custodianId)
        .eq("status", "in_progress")
        .order("start_time", { ascending: false })
        .order("id", { ascending: false })
        .limit(1);
      const { data: activeTravel, error: activeTravelError } = await query.maybeSingle();

      if (activeTravelError) {
        console.warn("[TravelLog] Failed to load active travel:", activeTravelError);
        return false;
      }

      if (!activeTravel) {
        console.warn("[TravelLog] No active travel to end");
        return false;
      }

      // Get GPS for end location (best-effort)
      const gpsEnd = options?.endGps || await this.getGPS();
      if (!gpsEnd) {
        console.warn("[TravelLog] Cannot end travel without GPS");
        return false;
      }

      // Calculate distance using road-based routing (OSRM) with fallback to air distance
      const { distance: km, method, accuracy } = await calculateDistanceWithFallback(
        activeTravel.gps_start_lat,
        activeTravel.gps_start_lng,
        gpsEnd.lat,
        gpsEnd.lng
      );

      console.log(
        `[TravelLog] Distance calculated: ${km.toFixed(2)} km (method: ${method}, accuracy: ${accuracy})`
      );

      // Fallback to odometer if distance is too small
      let finalKm = km;
      if (
        km < 0.05 &&
        activeTravel.odometer_start &&
        options?.odometerEnd
      ) {
        finalKm = Number(options.odometerEnd) - Number(activeTravel.odometer_start);
        console.log(`[TravelLog] Using odometer distance: ${finalKm.toFixed(2)} km`);
      }

      // Minimum distance check
      if (finalKm < 0.05) {
        console.warn("[TravelLog] Distance too small, not ending travel");
        return false;
      }

      const allowance = finalKm * (activeTravel.rate_per_km || 0);
      const nowUTC = new Date().toISOString();

      const { data: updatedTravel, error } = await supabase
        .from("travel_logs")
        .update({
          end_time: options?.endTime || nowUTC,
          gps_end_lat: gpsEnd.lat,
          gps_end_lng: gpsEnd.lng,
          odometer_end: options?.odometerEnd || null,
          km_covered: finalKm,
          allowance_amount: allowance,
          status: "completed",
        })
        .eq("id", activeTravel.id)
        .select("id")
        .single();

      if (error || !updatedTravel) {
        console.warn("[TravelLog] Failed to update travel end:", error);
        return false;
      }

      // Clear context when travel ends
      this.setTravelContext(null);
      this.notifyTravelStateChanged();

      console.log("[TravelLog] Travel ended successfully:", activeTravel.id);
      return true;
    } catch (error) {
      console.warn("[TravelLog] End travel failed:", error);
      return false;
    }
  }

  /**
   * End travel using a provided GPS end location
   * SAFE: Returns false on any failure without throwing
   */
  async endTravelAtCoordinates(
    custodianId: string,
    endGps: GPSCoordinates,
    options?: { odometerEnd?: string; allowZeroDistance?: boolean; endTime?: string }
  ): Promise<boolean> {
    try {
      const { data: activeTravel, error: activeTravelError } = await supabase
        .from("travel_logs")
        .select("*")
        .eq("custodian_id", custodianId)
        .eq("status", "in_progress")
        .order("start_time", { ascending: false })
        .order("id", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (activeTravelError) {
        console.warn("[TravelLog] Failed to load active travel:", activeTravelError);
        return false;
      }

      if (!activeTravel) {
        console.warn("[TravelLog] No active travel to end");
        return false;
      }

      const { distance: km, method, accuracy } = await calculateDistanceWithFallback(
        activeTravel.gps_start_lat,
        activeTravel.gps_start_lng,
        endGps.lat,
        endGps.lng
      );

      console.log(
        `[TravelLog] Distance calculated: ${km.toFixed(2)} km (method: ${method}, accuracy: ${accuracy})`
      );

      let finalKm = km;
      if (
        km < 0.05 &&
        activeTravel.odometer_start &&
        options?.odometerEnd
      ) {
        finalKm = Number(options.odometerEnd) - Number(activeTravel.odometer_start);
        console.log(`[TravelLog] Using odometer distance: ${finalKm.toFixed(2)} km`);
      }

      if (finalKm < 0.05 && !options?.allowZeroDistance) {
        console.warn("[TravelLog] Distance too small, not ending travel");
        return false;
      }

      const allowance = Math.max(0, finalKm) * (activeTravel.rate_per_km || 0);
      const nowUTC = toUTCISOString();

      const { data: updatedTravel, error } = await supabase
        .from("travel_logs")
        .update({
          end_time: options?.endTime || nowUTC,
          gps_end_lat: endGps.lat,
          gps_end_lng: endGps.lng,
          odometer_end: options?.odometerEnd || null,
          km_covered: Math.max(0, finalKm),
          allowance_amount: allowance,
          status: "completed",
        })
        .eq("id", activeTravel.id)
        .select("id")
        .single();

      if (error || !updatedTravel) {
        console.warn("[TravelLog] Failed to update travel end:", error);
        return false;
      }

      this.setTravelContext(null);
      this.notifyTravelStateChanged();

      console.log("[TravelLog] Travel ended successfully:", activeTravel.id);
      return true;
    } catch (error) {
      console.warn("[TravelLog] End travel failed:", error);
      return false;
    }
  }

  async completeHangingTravelLogs(custodianId: string): Promise<HangingTravelCompletionResult> {
    await this.resumePendingActions(custodianId);
    if (this.readPendingActions().some(action => action.custodianId === custodianId)) {
      throw new Error("Some travel checkpoints are still waiting for a network connection. Reconnect and retry before completing hanging logs.");
    }

    const { data: activeTravels, error: activeTravelsError } = await supabase
      .from("travel_logs")
      .select("*")
      .eq("custodian_id", custodianId)
      .eq("status", "in_progress")
      .order("start_time", { ascending: true });

    if (activeTravelsError) throw activeTravelsError;

    const travels = activeTravels || [];
    const result: HangingTravelCompletionResult = {
      total: travels.length,
      completed: 0,
      incomplete: 0,
      failed: 0,
    };
    if (travels.length === 0) return result;

    const currentGPS = await this.getGPS();
    const { data: lastLocation, error: locationError } = await supabase
      .from("custodian_locations")
      .select("latitude, longitude, recorded_at")
      .eq("custodian_id", custodianId)
      .maybeSingle();

    if (locationError) {
      console.warn("[TravelLog] Could not load the last recorded location:", locationError);
    }

    const lastRecordedGPS = parseGPSCoordinates(lastLocation?.latitude, lastLocation?.longitude);
    const now = toUTCISOString();

    for (const travel of travels) {
      const existingEndGPS = parseGPSCoordinates(travel.gps_end_lat, travel.gps_end_lng);
      const hasPartialEndGPS = travel.gps_end_lat != null || travel.gps_end_lng != null;
      const startGPS = parseGPSCoordinates(travel.gps_start_lat, travel.gps_start_lng);
      let endGPS = existingEndGPS;
      let gpsIncomplete = Boolean(travel.gps_incomplete) || !startGPS;

      if (!endGPS && !hasPartialEndGPS) {
        const startTime = Date.parse(travel.start_time || "");
        const locationTime = Date.parse(lastLocation?.recorded_at || "");
        const locationAppliesToTrip = lastRecordedGPS && Number.isFinite(startTime) &&
          Number.isFinite(locationTime) && locationTime >= startTime;

        if (currentGPS) {
          endGPS = currentGPS;
        } else if (locationAppliesToTrip) {
          endGPS = lastRecordedGPS;
          gpsIncomplete = true;
        } else if (startGPS) {
          endGPS = startGPS;
          gpsIncomplete = true;
        } else {
          gpsIncomplete = true;
        }
      } else if (hasPartialEndGPS && !existingEndGPS) {
        gpsIncomplete = true;
      }

      let kmCovered = travel.km_covered == null ? null : Number(travel.km_covered);
      if (kmCovered !== null && (!Number.isFinite(kmCovered) || kmCovered < 0)) {
        result.failed += 1;
        continue;
      }

      if (kmCovered === null && startGPS && endGPS) {
        const { distance } = await calculateDistanceWithFallback(
          startGPS.lat,
          startGPS.lng,
          endGPS.lat,
          endGPS.lng
        );
        kmCovered = Math.max(0, distance);
      }

      const update: Record<string, unknown> = {
        end_time: travel.end_time || now,
        status: "completed",
        gps_incomplete: gpsIncomplete,
        updated_at: now,
      };

      if (endGPS && !hasPartialEndGPS) {
        update.gps_end_lat = endGPS.lat;
        update.gps_end_lng = endGPS.lng;
      }
      if (travel.km_covered == null && kmCovered !== null) {
        update.km_covered = kmCovered;
        if (travel.allowance_amount == null) {
          update.allowance_amount = kmCovered * (Number(travel.rate_per_km) || 0);
        }
      }

      const { data: completedTravel, error: completionError } = await supabase
        .from("travel_logs")
        .update(update)
        .eq("id", travel.id)
        .eq("custodian_id", custodianId)
        .eq("status", "in_progress")
        .select("id")
        .maybeSingle();

      if (completionError || !completedTravel) {
        if (completionError) console.warn("[TravelLog] Failed to complete hanging travel:", completionError);
        result.failed += 1;
        continue;
      }

      result.completed += 1;
      if (gpsIncomplete) result.incomplete += 1;
    }

    const { data: remainingTravels, error: remainingError } = await this.getActiveTravel(custodianId);
    if (!remainingError && !remainingTravels) this.setTravelContext(null);
    this.notifyTravelStateChanged();

    return result;
  }

  /**
   * End active travel using the start-of-day GPS as the end location
   * SAFE: Returns false on any failure without throwing
   */
  async endTravelToStartOfDay(
    assignmentId: number,
    custodianId: string
  ): Promise<boolean> {
    try {
      const result = await this.enqueueAndProcess({
        id: this.createActionId(),
        kind: "end-of-day",
        createdAt: toUTCISOString(),
        assignmentId,
        custodianId,
      });
      return result.success;
    } catch (error) {
      console.warn("[TravelLog] End travel to start-of-day failed:", error);
      return false;
    }
  }

  /**
   * Calculate distance in kilometers using Haversine formula
   * @deprecated Use roadDistance.ts calculateDistanceWithFallback instead
   * Kept for backward compatibility and reference
   */
  private calculateDistance(
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number
  ): number {
    const R = 6371; // Earth's radius in km
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  /**
   * End current travel and immediately start a new one
   * Useful for transitioning between sites
   * SAFE: Returns new travel ID or null on failure
   */
  async endAndStartTravel(
    custodianId: string,
    newTravelOptions: TravelLogServiceOptions
  ): Promise<number | null> {
    try {
      // Preserve current context before ending
      const currentContext = this.getTravelContext();
      // Close the custodian's current segment before starting the next one.
      const ended = await this.endTravel(custodianId, newTravelOptions.assignmentId, {
        odometerEnd: newTravelOptions.odometerEnd,
        endGps: newTravelOptions.gps,
        endTime: newTravelOptions.startTime,
      });
      if (!ended) {
        console.warn("[TravelLog] Previous travel could not be closed; skipping new segment");
        return null;
      }
      // Small delay to ensure transaction completes
      await new Promise((resolve) => setTimeout(resolve, 100));
      // Start new travel with preserved context
      return await this.startTravel({
        ...newTravelOptions,
        context: newTravelOptions.context || currentContext || TravelContext.MANUAL,
      });
    } catch (error) {
      console.warn("[TravelLog] End and start travel failed:", error);
      return null;
    }
  }

  /**
   * Trigger a travel checkpoint: start if none active, otherwise chain
   * SAFE: Returns new travel ID or null on failure
   */
  async triggerCheckpoint(
    options: TravelLogServiceOptions
  ): Promise<number | null> {
    try {
      const action: PendingTravelAction = {
        id: this.createActionId(),
        kind: "checkpoint",
        createdAt: toUTCISOString(),
        assignmentId: options.assignmentId,
        custodianId: options.custodianId,
        vehicleType: options.vehicleType,
        context: options.context,
        gps: options.gps,
      };
      const result = await this.enqueueAndProcess(action);
      return result.travelId;
    } catch (error) {
      console.warn("[TravelLog] Trigger checkpoint failed:", error);
      return null;
    }
  }
}

// Export singleton instance
export const travelLogService = new TravelLogService();
