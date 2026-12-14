import { useEffect } from "react";
import { supabase } from "../api/supabaseClient";
import { useAuth } from "../context/AuthContext";
import { travelLogService } from "../utils/travelLogService";

const HEARTBEAT_MS = 60_000;

export default function LocationHeartbeat() {
  const { profile } = useAuth();

  useEffect(() => {
    if (!profile || profile.role !== "custodian") return;

    let cancelled = false;
    let timer: number | null = null;

    const stopHeartbeat = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };

    const getActiveTravel = async () => {
      return await supabase
        .from("travel_logs")
        .select("assignment_id")
        .eq("custodian_id", profile.id)
        .eq("status", "in_progress")
        .order("start_time", { ascending: false })
        .order("id", { ascending: false })
        .limit(1)
        .maybeSingle();
    };

    const send = async () => {
      if (cancelled || !navigator.onLine || document.visibilityState !== "visible" || !navigator.geolocation) return;

      const { data: active, error } = await getActiveTravel();
      if (error) return;
      if (!active) {
        stopHeartbeat();
        return;
      }

      navigator.geolocation.getCurrentPosition(async ({ coords }) => {
        if (cancelled) return;
        const { data: stillActive, error: activeCheckError } = await getActiveTravel();
        if (activeCheckError) return;
        if (!stillActive) {
          stopHeartbeat();
          return;
        }

        await supabase.from("custodian_locations").upsert({
          custodian_id: profile.id,
          latitude: coords.latitude,
          longitude: coords.longitude,
          accuracy_meters: coords.accuracy,
          assignment_id: stillActive.assignment_id,
          recorded_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
      }, () => undefined, { enableHighAccuracy: true, maximumAge: 15_000, timeout: 10_000 });
    };

    const reconcileTracking = async () => {
      void travelLogService.resumePendingActions(profile.id);
      if (cancelled || !navigator.onLine || document.visibilityState !== "visible" || !navigator.geolocation) {
        stopHeartbeat();
        return;
      }

      const { data: active, error } = await getActiveTravel();
      if (error) return;
      if (!active) {
        stopHeartbeat();
        return;
      }

      if (timer === null) {
        void send();
        timer = window.setInterval(() => void send(), HEARTBEAT_MS);
      }
    };

    window.addEventListener("online", reconcileTracking);
    window.addEventListener("travel-log-session-changed", reconcileTracking);
    document.addEventListener("visibilitychange", reconcileTracking);
    void reconcileTracking();

    return () => {
      cancelled = true;
      stopHeartbeat();
      window.removeEventListener("online", reconcileTracking);
      window.removeEventListener("travel-log-session-changed", reconcileTracking);
      document.removeEventListener("visibilitychange", reconcileTracking);
    };
  }, [profile]);

  return null;
}
