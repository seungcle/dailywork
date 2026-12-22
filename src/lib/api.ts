// 브라우저에서 내부 API를 호출하는 공통 함수
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

type Init = { method?: string; body?: unknown; form?: FormData };
const networkError = () => new ApiError(0, "NETWORK", "서버에 연결하지 못했습니다. 네트워크를 확인해 주세요.");

async function send(url: string, init: Init): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: init.method ?? (init.body !== undefined || init.form ? "POST" : "GET"),
      headers: init.body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: init.form ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
    });
  } catch {
    throw networkError();
  }
  if (!res.ok) {
    const e = (await res.json().catch(() => null))?.error;
    if (res.status === 401 && e?.code === "UNAUTHENTICATED" && typeof window !== "undefined") window.location.replace("/login");
    throw new ApiError(res.status, e?.code ?? "UNKNOWN", e?.message ?? "요청을 처리하지 못했습니다.", e?.details);
  }
  return res;
}

export async function api<T = unknown>(url: string, init: Init = {}): Promise<T> {
  const res = await send(url, init);
  return (await res.json().catch(() => null)) as T;
}

/** 서버가 만든 파일을 받아 저장한다. 파일 이름은 서버가 보낸 Content-Disposition을 따른다. */
export async function download(url: string, init: Init = {}) {
  const res = await send(url, init);
  const name = /filename\*=UTF-8''([^;]+)/.exec(res.headers.get("Content-Disposition") ?? "")?.[1];
  const blob = await res.blob().catch(() => { throw networkError(); });
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href;
  a.download = name ? decodeURIComponent(name) : "download";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 60_000); // 바로 지우면 저장이 시작되기 전에 끊기는 브라우저가 있다
}
