// Owner-only infrastructure adapter. The PC must stay on; this does not query the app or its data.
const base = "https://api.render.com/v1/services/srv-da4l58gjo6nc73db9j00";
const serviceId = "srv-da4l58gjo6nc73db9j00";
const serviceName = "chk-binance-workspace-mcp";
const error = {state: "error", enabled: null};
export function createRenderPower({key = "", dedicated = false, request = fetch, now = Date.now} = {}) {
  let busy = false, pending = null;
  const call = (suffix = "", method = "GET") => request(base + suffix, {
    method, redirect: "error", signal: AbortSignal.timeout(6000),
    headers: {authorization: "Bearer " + key, accept: "application/json"}
  });
  async function inspect() {
    const reply = await call();
    if (reply.status !== 200) throw Error();
    const service = await reply.json();
    if (service.id !== serviceId || service.name !== serviceName || service.type !== "web_service") throw Error();
    if (!["suspended","not_suspended"].includes(service.suspended)) throw Error();
    const cmd = service.serviceDetails?.envSpecificDetails?.startCommand;
    if (service.repo !== "https://github.com/Chasmet/APK-Installer-Web-CHK" ||
        service.branch !== "binance-portfolio-app" || (service.rootDir || "") !== "" ||
        cmd !== "cd chk-binance-workspace-mcp && npm start") throw Error();
    return service;
  }
  function status(service) {
    const enabled = service.suspended === "not_suspended";
    if (pending && (pending.target === enabled || pending.until <= now())) pending = null;
    if (pending) return {state: pending.target ? "starting" : "stopping", enabled: null, dedicated:true};
    // Unsuspended does not prove a free instance is awake; do not ping it.
    return {state: enabled ? "enabled" : "off", enabled, dedicated:true};
  }
  return async function power(wanted) {
    if (!dedicated) return [wanted === undefined ? 200 : 403, {...error, dedicated: false, code: "not_attested_dedicated"}];
    if (!key) return [503, {...error, dedicated: false, code: "controller_not_configured"}];
    if (busy) return [409, {...error, dedicated: false, code: "controller_busy"}];
    busy = true;
    try {
      const current = await inspect(), snapshot = status(current);
      if (wanted === undefined || snapshot.enabled === wanted) return [200, snapshot];
      if (pending) return [pending.target === wanted ? 202 : 409, snapshot];
      if (wanted && (!Array.isArray(current.suspenders) || !current.suspenders.length ||
          !current.suspenders.every(s => (typeof s === "string" ? s : s?.type) === "user")))
        return [409, {...error, dedicated: false, code: "provider_suspension"}];
      // Mark before sending. A transport timeout is ambiguous: do not replay POST.
      pending = {target: wanted, until: now() + 30000};
      const response = await call(wanted ? "/resume" : "/suspend", "POST");
      if (!response.ok) {
        if (response.status < 500) pending = null;
        return [502, {...error, dedicated: false, code: "render_request_not_confirmed"}];
      }
      const observed = status(await inspect());
      return [observed.enabled === null ? 202 : 200, observed];
    } catch { return [502, {...error, dedicated: false, code: "render_status_unknown"}]; }
    finally { busy = false; }
  };
}
