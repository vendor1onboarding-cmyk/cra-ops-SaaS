import React, { useEffect, useState , useRef} from "react";
import { supabase } from "../api/supabaseClient";
import AppLayout from "../components/Layout";
import ConfirmationModal from "../components/ConfirmationModal";
import { useAuth } from "../context/AuthContext";
import {
  MapContainer,
  TileLayer,
  Polyline,
  Marker,
  Popup,
} from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { formatIST, isTodayIST } from "../utils/time";
import { travelLogService, TravelContext } from "../utils/travelLogService";
import "leaflet-polylinedecorator";


/* ---------------- Utilities ---------------- */

function isValidCoord(v: any) {
  return typeof v === "number" && !isNaN(v);
}

function isToday(utc: string) {
  return isTodayIST(utc);
}

/**
 * Haversine formula for straight-line distance
 * @deprecated Use roadDistance.ts calculateDistanceWithFallback instead
 * Kept for backward compatibility and reference
 */
function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/* ---------------- Arrow Map ---------------- */

function bearing(lat1: number, lon1: number, lat2: number, lon2: number) {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.cos(toRad(lon2 - lon1));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}


/* ---------------- Component ---------------- */

export default function TravelTracking() {
  const { profile } = useAuth();

  const [assignmentId, setAssignmentId] = useState<number | null>(null);
  const [vehicleType, setVehicleType] = useState("bike");
  const [ratePerKm, setRatePerKm] = useState(0);

  const [segments, setSegments] = useState<any[]>([]);
  const [activeTravel, setActiveTravel] = useState<any | null>(null);
  const [inProgressTravels, setInProgressTravels] = useState<any[]>([]);

  const [odoStart, setOdoStart] = useState("");
  const [odoEnd, setOdoEnd] = useState("");

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [showConfirm, setShowConfirm] = useState(false);
  const [confirmMessage, setConfirmMessage] = useState("");
  const [showCompleteHangingConfirm, setShowCompleteHangingConfirm] = useState(false);
  const [completingHangingTravels, setCompletingHangingTravels] = useState(false);
  
  const [playIndex, setPlayIndex] = useState<number | null>(null);
    const [isPlaying, setIsPlaying] = useState(false);
const playbackTimerRef = useRef<number | null>(null);
const isPlayingRef = useRef(false);
	
  
  /* ---------------- Load ---------------- */

  async function refreshTravelLogs() {
    if (!profile) return;

    const { data: logs, error: logsError } = await supabase
      .from("travel_logs")
      .select("*")
      .eq("custodian_id", profile.id)
      .order("created_at", { ascending: true });

    if (logsError) {
      setError("Unable to refresh travel history. Please retry.");
      throw logsError;
    }

    const rows = logs || [];
    const clean = rows.filter(
      l => l && l.start_time && isValidCoord(Number(l.gps_start_lat)) && isValidCoord(Number(l.gps_start_lng))
    );
    const activeRows = rows
      .filter(l => l?.status === "in_progress")
      .sort((a, b) => Date.parse(b.start_time || "") - Date.parse(a.start_time || "") || Number(b.id) - Number(a.id));

    setSegments(clean);
    setInProgressTravels(activeRows);
    setActiveTravel(activeRows[0] || null);
  }
  
    useEffect(() => {
    if (!profile) return;

    async function load() {
      const { data: assignment } = await supabase
        .from("assignments")
        .select("id")
        .eq("custodian_id", profile.id)
        .eq("status", "open")
        .order("assignment_date", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (assignment) setAssignmentId(assignment.id);

      const { data: rate } = await supabase
        .from("vehicle_rates")
        .select("rate_per_km")
        .eq("vehicle_type", vehicleType)
        .maybeSingle();

      setRatePerKm(rate?.rate_per_km || 0);

      await refreshTravelLogs();
    }

    load();
  }, [profile, vehicleType]);


const todayKey = segments
  .filter(s => s.start_time)
  .map(s => s.id)
  .join(",");
  
useEffect(() => {
  return () => {
    if (playbackTimerRef.current) {
      clearInterval(playbackTimerRef.current);
    }
  };
}, []);

useEffect(() => {
  if (todaySegments.length === 0) return;
  setPlayIndex(null);
}, [todayKey]);


  /* ---------------- Start / End ---------------- */

  async function startTravel() {
    if (loading) return;
    if (!assignmentId || activeTravel) return;

    setLoading(true);
    setError(null);

    try {
      const id = await travelLogService.startTravel({
        assignmentId,
        custodianId: profile!.id,
        vehicleType,
        ratePerKm,
        odometerStart: odoStart || undefined,
        context: TravelContext.MANUAL,
      });
      if (id === null) throw new Error("Could not start travel. Check GPS permission and connection, then retry.");

      const { data, error } = await supabase
        .from("travel_logs")
        .select("*")
        .eq("id", id)
        .single();
      if (error || !data) throw error || new Error("Travel started but could not be loaded.");

      setActiveTravel(data);
      setSegments(prev => [...prev, data]);
      setInProgressTravels(prev => [...prev, data]);
      setOdoStart("");
      setInfo("Travel started.");
      setConfirmMessage("Travel started successfully.");
      setShowConfirm(true);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  async function endTravel() {
    if (loading) return;
    if (!activeTravel) return;

    setLoading(true);
    setError(null);

    try {
      const ended = await travelLogService.endTravel(profile!.id, assignmentId || undefined, {
        odometerEnd: odoEnd || undefined,
      });
      if (!ended) throw new Error("Could not end travel. Check GPS permission, distance, and connection, then retry.");

      const { data: completedTravel, error } = await supabase
        .from("travel_logs")
        .select("*")
        .eq("id", activeTravel.id)
        .single();
      if (error || !completedTravel) throw error || new Error("Travel ended but could not be loaded.");

      setActiveTravel(null);
      setSegments(prev => prev.map(segment =>
        segment.id === completedTravel.id ? completedTravel : segment
      ));
      const remainingActive = inProgressTravels.filter(segment => segment.id !== completedTravel.id);
      setInProgressTravels(remainingActive);
      setActiveTravel([...remainingActive].reverse().find(segment =>
        isValidCoord(Number(segment.gps_start_lat)) && isValidCoord(Number(segment.gps_start_lng))
      ) || null);
      setOdoEnd("");
      setInfo(`Travel completed (${Number(completedTravel.km_covered || 0).toFixed(2)} km).`);
      setConfirmMessage("Travel ended successfully.");
      setShowConfirm(true);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  async function completeHangingTravelLogs() {
    if (!profile || completingHangingTravels || inProgressTravels.length === 0) return;

    setCompletingHangingTravels(true);
    setError(null);
    setInfo(null);
    try {
      const result = await travelLogService.completeHangingTravelLogs(profile.id);
      await refreshTravelLogs();
      if (result.failed > 0) {
        setError(`Completed ${result.completed} of ${result.total} travel records. ${result.failed} remain active; retry after checking your connection.`);
      } else if (result.incomplete > 0) {
        setInfo(`Completed ${result.completed} travel records. ${result.incomplete} were closed with incomplete GPS data and are flagged for review.`);
      } else {
        setInfo(`Completed all ${result.completed} hanging travel records.`);
      }
      setShowCompleteHangingConfirm(false);
    } catch (completionError: any) {
      setError(completionError?.message || "Could not complete hanging travel records. Please retry.");
    } finally {
      setCompletingHangingTravels(false);
    }
  }

  /* ---------------- Map Data (TODAY ONLY) ---------------- */

  const todaySegments = segments.filter(s => isToday(s.start_time));
  const mapCenter = activeTravel &&
    isValidCoord(Number(activeTravel.gps_start_lat)) &&
    isValidCoord(Number(activeTravel.gps_start_lng))
    ? [activeTravel.gps_start_lat, activeTravel.gps_start_lng]
    : todaySegments.length > 0
    ? [todaySegments[0].gps_start_lat, todaySegments[0].gps_start_lng]
    : null;
/* ---------------- Derived playback segments ---------------- */
const completedTodaySegments = todaySegments.filter(
  s =>
    isValidCoord(s.gps_end_lat) &&
    isValidCoord(s.gps_end_lng)
);

const playbackSegments =
  playIndex === null
    ? completedTodaySegments
    : completedTodaySegments.slice(0, playIndex + 1);

function startPlayback() {
  if (completedTodaySegments.length === 0) return;
  if (playbackTimerRef.current) return; // 🛑 prevent double start

  stopPlayback();
  isPlayingRef.current = true;
  setIsPlaying(true);

  playbackTimerRef.current = setInterval(() => {
    setPlayIndex(prev => {
      if (prev === null) return 0;
      if (prev >= todaySegments.length - 1) {
        stopPlayback();
        return prev;
      }
      return prev + 1;
    });
  }, 800);
}

function stopPlayback() {
  isPlayingRef.current = false;
  setIsPlaying(false);

  if (playbackTimerRef.current) {
    clearInterval(playbackTimerRef.current);
    playbackTimerRef.current = null;
  }
}


  /* ---------------- UI ---------------- */

  return (
    <AppLayout>
      <div className="container py-4 space-y-4 relative">
        <h2 className="text-lg font-semibold text-primary">
          Travel Tracking
        </h2>

        {profile?.role === "custodian" && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4">
            <div>
              <p className="text-sm font-semibold text-amber-950">IN_PROGRESS travel records</p>
              <p className="text-xs text-amber-800">{inProgressTravels.length} currently open for your account</p>
            </div>
            <button
              type="button"
              onClick={() => setShowCompleteHangingConfirm(true)}
              disabled={loading || completingHangingTravels || inProgressTravels.length === 0}
              className="rounded bg-amber-700 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Complete Hanging Travel Log ({inProgressTravels.length})
            </button>
          </div>
        )}

        {error && (
          <div className="bg-red-50 border border-red-300 p-3 rounded text-sm">
            {error}
          </div>
        )}

        {info && (
          <div className="bg-green-50 border border-green-300 p-3 rounded text-sm">
            {info}
          </div>
        )}

        {activeTravel && (
          <div className="text-sm text-slate-700">
            🚗 Travel in progress since {formatIST(activeTravel.start_time)}
          </div>
        )}

        {/* MAP – TODAY ONLY */}
       
	   {mapCenter && (
<div className="relative z-0 overflow-hidden">
          <div className="bg-white rounded-xl border shadow-sm p-3">
            <div className="h-72 rounded overflow-hidden">
			 <MapContainer
                center={mapCenter as any}
                zoom={14}
                className="h-full w-full"
              >
                <TileLayer
                  url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                />

                {playbackSegments.map((s, i) => {
  const hasEnd =
    isValidCoord(s.gps_end_lat) &&
    isValidCoord(s.gps_end_lng);

  if (!hasEnd) return null;


  return (
    <React.Fragment key={i}>
      {/* Polyline */}
	  
      <Polyline
        positions={[
          [s.gps_start_lat, s.gps_start_lng],
          [s.gps_end_lat, s.gps_end_lng],
        ]}
		
        pathOptions={{ color: "#2563eb", weight: 5 }}
      />
	  
{/* 🚦 Start marker */}
<Marker
  position={[s.gps_start_lat, s.gps_start_lng]}
  icon={L.divIcon({
    className: "",
    iconSize: [26, 26],
    iconAnchor: [13, 26],
    html: `<div style="font-size:22px;">🚦</div>`,
  })}
>
  <Popup>Start</Popup>
</Marker>

{/* 🏁 End marker */}
<Marker
  position={[s.gps_end_lat, s.gps_end_lng]}
  icon={L.divIcon({
    className: "",
    iconSize: [26, 26],
    iconAnchor: [13, 26],
    html: `<div style="font-size:22px;">🏁</div>`,
  })}
>
  <Popup>End</Popup>
</Marker>

      {/* 📏 Distance label */}
      {typeof s.km_covered === "number" && s.km_covered > 0 && (
        <Marker
          position={[
            (s.gps_start_lat + s.gps_end_lat) / 2,
            (s.gps_start_lng + s.gps_end_lng) / 2,
          ]}
          icon={L.divIcon({
            className: "",
            iconSize: [64, 22],
            iconAnchor: [32, 11],
            html: `
              <div style="
                background:#1e293b;
                color:white;
                padding:2px 6px;
                border-radius:6px;
                font-size:11px;
                font-weight:600;
                white-space:nowrap;
                box-shadow:0 2px 6px rgba(0,0,0,0.25);
              ">
                ${s.km_covered.toFixed(2)} km
              </div>
            `,
          })}
        />
      )}
    </React.Fragment>
  );
})}

{activeTravel &&
  isValidCoord(activeTravel.gps_start_lat) &&
  isValidCoord(activeTravel.gps_start_lng) && (
    <Marker
      position={[
        activeTravel.gps_start_lat,
        activeTravel.gps_start_lng,
      ]}
      icon={L.divIcon({
        className: "",
        iconSize: [20, 20],
        iconAnchor: [10, 10],
        html: `
          <div style="
            width:14px;
            height:14px;
            background:#22c55e;
            border-radius:50%;
            border:3px solid white;
            box-shadow:0 0 10px rgba(34,197,94,0.9);
            animation:pulse 1.5s infinite;
          "></div>
        `,
      })}
    >
      <Popup>🧭 You are here</Popup>
    </Marker>
)}

              </MapContainer>
			  
  </div>
<input
  type="range"
  min={0}
  max={todaySegments.length - 1}
  value={playIndex ?? todaySegments.length - 1}
  onChange={(e) => {
    stopPlayback();
    setPlayIndex(Number(e.target.value));
  }}
  className="w-full"
/>

<button
  onClick={() => {
    if (isPlaying) stopPlayback();
    else startPlayback();
  }}
  className="text-sm font-semibold text-slate-700 mb-2"
>
  {isPlaying ? "⏸ Pause" : "▶ Route Playback"}
</button>


{/* Legend */}
      <div className="mt-3 grid grid-cols-2 gap-3 text-xs text-slate-600">
        <div className="flex items-center gap-2">
          <span className="w-4 h-1 bg-blue-600 rounded" />
          Completed Travel
        </div>
        <div className="flex items-center gap-2">
  <span className="w-4 h-1 border-t-2 border-dashed border-amber-500" />
  In-Progress Travel
</div>
<div className="flex items-center gap-2">
  🧭 You are here
</div>

        <div className="flex items-center gap-2">🚦 Start</div>
        <div className="flex items-center gap-2">🏁 End       </div>
				      </div>
            </div>
          </div>
        )}


        {/* FORM */}
        <div className="bg-white rounded shadow p-4 space-y-3">
          <select
            value={vehicleType}
            onChange={e => setVehicleType(e.target.value)}
            className="w-full border rounded px-2 py-1"
          >
            <option value="bike">Bike</option>
            <option value="car">Car</option>
            <option value="van">Van</option>
          </select>

          <input
            placeholder="Odometer Start"
            value={odoStart}
            onChange={e => setOdoStart(e.target.value)}
            className="w-full border rounded px-2 py-1"
          />

         <button
  onClick={startTravel}
  disabled={loading || !!activeTravel}
  className={`w-full ${
    activeTravel
      ? "bg-slate-300 text-slate-500 cursor-not-allowed"
      : "bg-blue-600 hover:bg-blue-700 text-white"
  } px-4 py-2 rounded font-semibold`}
>
  {loading && !activeTravel ? "Starting..." : "🚦 Start Travel"}
</button>


          <input
            placeholder="Odometer End"
            value={odoEnd}
            onChange={e => setOdoEnd(e.target.value)}
            className="w-full border rounded px-2 py-1"
          />

         <button
  onClick={endTravel}
  disabled={loading || !activeTravel}
  className={`w-full ${
    !activeTravel
      ? "bg-slate-300 text-slate-500 cursor-not-allowed"
      : "bg-green-600 hover:bg-green-700 text-white"
  } px-4 py-2 rounded font-semibold`}
>
  {loading && activeTravel ? "Ending..." : "🏁 End Travel"}
</button>

        </div>
      </div>

      <ConfirmationModal
        open={showConfirm}
        title="Travel Update"
        message={confirmMessage}
        confirmLabel="Done"
        onConfirm={() => setShowConfirm(false)}
      />
      <ConfirmationModal
        open={showCompleteHangingConfirm}
        title="Complete Hanging Travel Logs?"
        message={`This will close ${inProgressTravels.length} active travel record(s). The app will use a current GPS fix when available, otherwise a previously recorded valid point, and will flag incomplete GPS data.`}
        confirmLabel="Complete Travel Logs"
        isLoading={completingHangingTravels}
        onConfirm={() => void completeHangingTravelLogs()}
        onCancel={() => setShowCompleteHangingConfirm(false)}
      />
    </AppLayout>
  );
}
