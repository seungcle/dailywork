"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, Delete, Loader2, LogIn, LogOut, Moon, XCircle } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { formatPhone, formatTime } from "@/lib/format";
import { cn } from "@/lib/utils";

type Lookup = {
  name: string;
  state: "can_clock_in" | "working" | "completed_today" | "needs_admin";
  overtime: "ok" | "no_record" | "too_early" | "confirmed";
  // 배포 전 서버는 이 두 칸을 주지 않으므로 없을 수도 있다.
  bankName?: string | null;
  accountNumber?: string | null;
};
type Action = "clock_in" | "overtime";
type Screen =
  | { kind: "input" }
  | { kind: "confirm"; phone: string; worker: Lookup }
  | { kind: "result"; ok: true; action: Action; name: string; at: string }
  | { kind: "result"; ok: false; message: string };

const PREFIX = "010";
const MAX_DIGITS = 8; // 010 뒤의 8자리만 누른다
const RESULT_SECONDS = 10; // 완료 화면에서 번호 입력으로 돌아가기까지
const CONFIRM_IDLE_MS = 20000;

// 평소(출근) 모드 안내
const STATE_HINT: Record<Lookup["state"], string | null> = {
  can_clock_in: null,
  working: "이미 출근했습니다. 퇴근은 18시에 자동으로 기록됩니다.",
  completed_today: "오늘 근무가 끝났습니다. 야근하셨다면 야근 모드로 기록해 주세요.",
  needs_admin: "이전 근무의 퇴근 기록이 없습니다. 관리자에게 문의해 주세요.",
};
// 야근 모드 안내
const OVERTIME_HINT: Record<Lookup["overtime"], string | null> = {
  ok: null,
  no_record: "오늘 출근 기록이 없어 야근을 기록할 수 없습니다.",
  too_early: "야근 기록은 18시 이후에 할 수 있습니다.",
  confirmed: "정산이 확정된 날짜입니다. 관리자에게 문의해 주세요.",
};

function Clock() {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    // 서버 렌더링과 시각이 어긋나지 않도록 브라우저에서만 표시한다.
    const tick = () => setNow(new Date());
    const first = setTimeout(tick, 0);
    const t = setInterval(tick, 1000);
    return () => { clearTimeout(first); clearInterval(t); };
  }, []);
  if (!now) return <div className="h-14" />;
  return (
    <div className="text-right">
      <div className="text-4xl font-bold tabular-nums">{formatTime(now.toISOString())}</div>
      <div className="text-sm text-blue-200">{new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "long", day: "numeric", weekday: "short" }).format(now)}</div>
    </div>
  );
}

const COUNT_REFRESH_MS = 30_000;
const kstHour = (iso: string) => Number(new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Seoul", hour: "numeric", hourCycle: "h23" }).format(new Date(iso)));

type TodayCounts = { count: number; laborers?: number; staff?: number };

/**
 * 오늘 출근한 인원. 30초마다, 그리고 누가 출근을 찍을 때마다 새로 읽는다. 못 읽으면 직전 숫자를 그대로 둔다.
 * 작업자·직원 인원을 나눠 보여 준다. 서버가 아직 나눈 값을 주지 않으면(배포 직후 등) 전체 인원만 보인다.
 */
function TodayCount({ refreshKey }: { refreshKey: number }) {
  const [c, setC] = useState<TodayCounts | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => api<TodayCounts>("/api/kiosk/today").then((r) => { if (alive) setC(r); }).catch(() => { /* 다음 주기에 다시 읽는다 */ });
    void load();
    const t = setInterval(load, COUNT_REFRESH_MS);
    return () => { alive = false; clearInterval(t); };
  }, [refreshKey]);
  const split = c && typeof c.laborers === "number" && typeof c.staff === "number";
  return (
    <div className="rounded-xl bg-white/10 px-5 py-2 text-center">
      <div className="text-sm text-blue-200">오늘 출근</div>
      {split ? (
        <div className="text-3xl font-bold tabular-nums whitespace-nowrap">
          <span className="mr-1 text-xl font-semibold">작업자</span>{c.laborers}<span className="ml-1 text-xl font-semibold">명</span>
          <span className="mx-2 text-xl text-blue-200">·</span>
          <span className="mr-1 text-xl font-semibold">직원</span>{c.staff}<span className="ml-1 text-xl font-semibold">명</span>
        </div>
      ) : (
        <div className="text-3xl font-bold tabular-nums">{c?.count ?? "-"}<span className="ml-1 text-xl font-semibold">명</span></div>
      )}
    </div>
  );
}

export function KioskScreen({ deviceName }: { deviceName: string }) {
  const [digits, setDigits] = useState("");
  const [screen, setScreen] = useState<Screen>({ kind: "input" });
  const [busy, setBusy] = useState(false);
  // 야근 모드: 18시 이후 일을 마친 사람이 실제 퇴근 시각을 찍는다. 한 번 쓰고 나면 평소 모드로 돌아간다.
  const [overtime, setOvertime] = useState(false);
  const [recorded, setRecorded] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const reset = useCallback(() => { setDigits(""); setOvertime(false); setScreen({ kind: "input" }); }, []);

  // 결과 화면과 확인 화면은 잠시 뒤 자동으로 처음으로 돌아간다.
  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    if (screen.kind === "confirm") timer.current = setTimeout(reset, CONFIRM_IDLE_MS);
    return () => { if (timer.current) clearTimeout(timer.current); };
  }, [screen, reset]);

  // 태블릿 화면이 꺼지지 않게 요청한다(지원 기기에서만).
  useEffect(() => {
    let lock: { release?: () => Promise<void> } | null = null;
    const request = async () => {
      try { lock = await (navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<{ release: () => Promise<void> }> } }).wakeLock?.request("screen") ?? null; } catch { /* 지원하지 않으면 무시 */ }
    };
    void request();
    const onVisible = () => { if (document.visibilityState === "visible") void request(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { document.removeEventListener("visibilitychange", onVisible); void lock?.release?.(); };
  }, []);

  const fail = useCallback((e: unknown) => {
    if (e instanceof ApiError && e.code === "KIOSK_NOT_REGISTERED") {
      window.location.replace("/kiosk/setup");
      return;
    }
    setScreen({ kind: "result", ok: false, message: (e as Error).message });
  }, []);

  const submitNumber = useCallback(async () => {
    if (digits.length !== MAX_DIGITS || busy) return;
    setBusy(true);
    try {
      const phone = PREFIX + digits;
      const worker = await api<Lookup>("/api/kiosk/lookup", { body: { phone } });
      setScreen({ kind: "confirm", phone, worker });
    } catch (e) { fail(e); } finally { setBusy(false); }
  }, [digits, busy, fail]);

  const record = useCallback(async (phone: string, action: Action) => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await api<{ at: string; name: string }>("/api/kiosk/attendance", { body: { phone, action } });
      setScreen({ kind: "result", ok: true, action, name: r.name, at: r.at });
      setRecorded((n) => n + 1);
    } catch (e) { fail(e); } finally { setBusy(false); }
  }, [busy, fail]);

  const press = useCallback((d: string) => setDigits((v) => (v.length >= MAX_DIGITS ? v : v + d)), []);
  const back = useCallback(() => setDigits((v) => v.slice(0, -1)), []);

  // 외장 키보드 입력 지원
  useEffect(() => {
    if (screen.kind !== "input") return;
    const onKey = (e: KeyboardEvent) => {
      // 처리한 키는 초점이 있는 버튼(야근 모드 등)에 다시 전달되지 않게 막는다.
      if (/^[0-9]$/.test(e.key)) { e.preventDefault(); press(e.key); }
      else if (e.key === "Backspace") { e.preventDefault(); back(); }
      else if (e.key === "Enter") { e.preventDefault(); void submitNumber(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [screen.kind, press, back, submitNumber]);

  return (
    <div className={cn("flex h-full flex-col transition-colors", overtime && "bg-indigo-950")}>
      <header className="flex items-center justify-between gap-4 px-8 py-4">
        <div>
          <div className="text-xl font-bold">{overtime ? "야근 퇴근 기록" : "출근 체크"}</div>
          <div className="text-sm text-blue-200">{deviceName}</div>
        </div>
        {screen.kind === "input" && (
          <button type="button" aria-pressed={overtime} onClick={(e) => { setOvertime((v) => !v); e.currentTarget.blur(); }}
            className={cn("flex h-14 items-center gap-2 rounded-xl px-5 text-xl font-bold", overtime ? "bg-amber-400 text-slate-900" : "bg-white/15 active:bg-white/25")}>
            <Moon className="size-6" />{overtime ? "야근 모드 끄기" : "야근 모드"}
          </button>
        )}
        <div className="flex items-center gap-6">
          <TodayCount refreshKey={recorded} />
          <Clock />
        </div>
      </header>

      <main className="flex min-h-0 flex-1 items-center justify-center overflow-auto px-6 pb-6">
        {screen.kind === "input" && (
          <div className="flex w-full max-w-md flex-col gap-3">
            <div className="flex h-20 shrink-0 flex-col items-center justify-center rounded-xl bg-white/10">
              <div className="text-sm text-blue-200">{overtime ? "야근을 마친 분은 휴대폰 번호 뒤 8자리를 눌러 주세요" : "휴대폰 번호 뒤 8자리를 눌러 주세요"}</div>
              <PhoneDisplay digits={digits} />
            </div>
            <div className="grid grid-cols-3 gap-3">
              {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => (
                <Key key={d} onClick={() => press(d)}>{d}</Key>
              ))}
              <Key onClick={back} aria-label="한 글자 지우기" muted><Delete className="size-9" /></Key>
              <Key onClick={() => press("0")}>0</Key>
              <Key onClick={() => setDigits("")} muted className="text-2xl">전체삭제</Key>
            </div>
            <button type="button" disabled={digits.length !== MAX_DIGITS || busy} onClick={submitNumber}
              className="flex h-20 shrink-0 items-center justify-center gap-2 rounded-xl bg-blue-500 text-3xl font-bold active:bg-blue-600 disabled:opacity-40">
              {busy && <Loader2 className="size-7 animate-spin" />}확인
            </button>
          </div>
        )}

        {screen.kind === "confirm" && (
          <div className="flex w-full max-w-3xl flex-col items-center gap-7 text-center">
            <div>
              <div className="text-lg text-blue-200 tabular-nums">{formatPhone(screen.phone)}</div>
              <div className="mt-1 text-2xl font-semibold text-blue-200 tabular-nums">
                {screen.worker.accountNumber
                  ? [screen.worker.bankName, screen.worker.accountNumber].filter(Boolean).join(" ")
                  : screen.worker.bankName ? `${screen.worker.bankName} 계좌 확인 필요 (관리자에게 문의)` : "등록된 계좌 없음"}
              </div>
              <div className="mt-1 text-6xl font-bold">{screen.worker.name} 님</div>
              <div className="mt-3 text-xl text-blue-100">본인이 맞으면 아래 버튼을 눌러 주세요.</div>
            </div>
            {(() => {
              const hint = overtime ? OVERTIME_HINT[screen.worker.overtime] : STATE_HINT[screen.worker.state];
              return hint && <div className="rounded-lg bg-amber-400 px-5 py-3 text-xl font-semibold text-slate-900">{hint}</div>;
            })()}
            {overtime ? (
              <button type="button" disabled={busy || screen.worker.overtime !== "ok"} onClick={() => record(screen.phone, "overtime")}
                className="flex h-44 w-full max-w-xl flex-col items-center justify-center gap-2 rounded-2xl bg-orange-500 text-4xl font-bold active:bg-orange-600 disabled:bg-white/10 disabled:text-white/30">
                <LogOut className="size-11" />야근 퇴근 기록
              </button>
            ) : (
              <button type="button" disabled={busy || screen.worker.state !== "can_clock_in"} onClick={() => record(screen.phone, "clock_in")}
                className="flex h-44 w-full max-w-xl flex-col items-center justify-center gap-2 rounded-2xl bg-blue-500 text-4xl font-bold active:bg-blue-600 disabled:bg-white/10 disabled:text-white/30">
                <LogIn className="size-11" />출근하기
              </button>
            )}
            <button type="button" onClick={reset} className="h-16 w-64 rounded-xl bg-white/15 text-2xl font-semibold active:bg-white/25">취소</button>
          </div>
        )}

        {screen.kind === "result" && (
          <div className={cn("flex h-full max-h-[34rem] w-full max-w-3xl flex-col items-center justify-center gap-5 rounded-3xl px-8 text-center", screen.ok ? "bg-emerald-600" : "bg-red-600")} role="status">
            {screen.ok ? <CheckCircle2 className="size-28" /> : <XCircle className="size-28" />}
            {screen.ok ? (
              <>
                <div className="text-5xl font-bold">{screen.action === "clock_in" ? "출근 완료" : "야근 퇴근 완료"}</div>
                <div className="text-3xl">{screen.name} 님 · {formatTime(screen.at)}</div>
                {screen.action === "clock_in" && (
                  <div className="text-xl opacity-90">
                    {kstHour(screen.at) < 18
                      ? "퇴근은 18시에 자동으로 기록됩니다. 야근하면 일이 끝난 뒤 야근 모드로 찍어 주세요."
                      : "18시 이후 출근은 자동 퇴근이 없습니다. 일이 끝나면 야근 모드로 퇴근을 찍어 주세요."}
                  </div>
                )}
              </>
            ) : (
              <>
                <div className="text-5xl font-bold">처리되지 않았습니다</div>
                <div className="text-3xl leading-snug">{screen.message}</div>
              </>
            )}
            <BackCountdown key={screen.kind + (screen.ok ? screen.at : screen.message)} seconds={RESULT_SECONDS} onDone={reset} />
          </div>
        )}
      </main>
    </div>
  );
}

/** 010과 하이픈은 고정으로 보여 주고 아직 안 누른 자리는 흐리게 표시한다. */
function PhoneDisplay({ digits }: { digits: string }) {
  const slot = (i: number) => (
    <span key={i} className={cn(i >= digits.length && "text-white/30")}>{digits[i] ?? "_"}</span>
  );
  const seq = (from: number) => [from, from + 1, from + 2, from + 3].map(slot);
  return (
    <div aria-live="polite" aria-label={`${PREFIX} ${digits}`} className="text-4xl font-bold tracking-wide tabular-nums">
      {PREFIX}-{seq(0)}-{seq(4)}
    </div>
  );
}

/** 남은 초를 보여 주고 0이 되면 처음 화면으로 돌아간다. 버튼을 누르면 바로 돌아간다. */
function BackCountdown({ seconds, onDone }: { seconds: number; onDone: () => void }) {
  const [left, setLeft] = useState(seconds);
  useEffect(() => {
    const t = setInterval(() => setLeft((s) => s - 1), 1000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => { if (left <= 0) onDone(); }, [left, onDone]);
  return (
    <div className="mt-2 flex flex-col items-center gap-3">
      <div className="text-xl opacity-90"><span className="text-3xl font-bold tabular-nums">{Math.max(left, 0)}</span>초 후 번호 입력 화면으로 돌아갑니다</div>
      <button type="button" onClick={onDone} className="h-16 w-72 rounded-xl bg-white text-2xl font-bold text-slate-900 active:bg-white/80">처음으로</button>
    </div>
  );
}

function Key({ children, muted, className, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { muted?: boolean }) {
  return (
    <button type="button" {...props} className={cn("flex h-20 items-center justify-center rounded-xl text-4xl font-semibold tabular-nums", muted ? "bg-white/5 active:bg-white/20" : "bg-white/15 active:bg-white/30", className)}>
      {children}
    </button>
  );
}
