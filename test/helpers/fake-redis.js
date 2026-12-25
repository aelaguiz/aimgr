import { HOUR_MS, PACE_WINDOWS, REFILL_DROP_POINTS, SAMPLE_SPACING_MS } from "../../src/status/pool-pace.js";
export class FakeRedisClient {
  constructor({ nowMs = 0 } = {}) {
    this.values = new Map();
    this.sets = new Map();
    this.expirations = new Map();
    this.isOpen = true;
    this.nowMs = nowMs;
  }

  advanceTime(milliseconds) {
    this.nowMs += milliseconds;
  }

  expireIfNeeded(key) {
    const expiresAt = this.expirations.get(key);
    if (expiresAt !== undefined && expiresAt <= this.nowMs) {
      this.values.delete(key);
      this.expirations.delete(key);
    }
  }

  async get(key) {
    this.expireIfNeeded(key);
    return this.values.get(key) ?? null;
  }

  async set(key, value, options = {}) {
    this.expireIfNeeded(key);
    const condition = options.condition ?? (options.NX ? "NX" : options.XX ? "XX" : null);
    if (condition === "NX" && this.values.has(key)) return null;
    if (condition === "XX" && !this.values.has(key)) return null;
    this.values.set(key, value);
    const expiration = options.expiration;
    const px = expiration?.type === "PX" ? expiration.value : options.PX;
    if (Number.isFinite(px)) {
      this.expirations.set(key, this.nowMs + px);
    } else {
      this.expirations.delete(key);
    }
    return "OK";
  }

  async hGetAll(key) {
    return { ...this.values.get(key) };
  }

  async hSet(key, values) {
    this.values.set(key, { ...this.values.get(key), ...values });
  }

  async sAdd(key, member) {
    const set = this.sets.get(key) ?? new Set();
    const had = set.has(member);
    set.add(member);
    this.sets.set(key, set);
    return had ? 0 : 1;
  }

  async sMembers(key) {
    return [...(this.sets.get(key) ?? new Set())];
  }

  async mGet(keys) {
    return Promise.all(keys.map((key) => this.get(key)));
  }

  async del(keys) {
    const list = Array.isArray(keys) ? keys : [keys];
    let deleted = 0;
    for (const key of list) {
      if (this.values.delete(key)) deleted += 1;
      if (this.sets.delete(key)) deleted += 1;
      this.expirations.delete(key);
    }
    return deleted;
  }

  async eval(script, { keys = [], arguments: args = [] } = {}) {
    const [key, targetKey] = keys;
    this.expireIfNeeded(key);
    if (script.includes("AIMGR_WEEKLY_OPENING_V1")) {
      if (this.values.get(key) !== args[0]) return 0;
      this.values.set(key, args[1]);
      return 1;
    }
    if (script.includes("AIMGR_WEEKLY_USAGE_V2")) {
      const current = JSON.parse(args[0]);
      const now = Number(args[1]);
      const plan = args[2];
      const record = args[3] === "record";
      const cutoff = now - 25 * HOUR_MS;
      const history = JSON.parse(this.values.get(key) ?? "[]");
      const recent = [];
      for (const entry of history) {
        if (Number.isFinite(entry.weekUsedPercent) && entry.weekUsedPercent >= 0 && entry.weekUsedPercent <= 100
            && Number.isFinite(entry.weekResetAt) && entry.weekResetAt > entry.observedAtMs
            && entry.observedAtMs >= cutoff && entry.observedAtMs > (recent.at(-1)?.observedAtMs ?? 0)) recent.push(entry);
      }
      const newest = recent.at(-1);
      let changed = recent.length !== history.length;
      if (current && (!newest || current.observedAtMs > newest.observedAtMs &&
          (current.observedAtMs - newest.observedAtMs >= SAMPLE_SPACING_MS ||
            current.plan !== newest.plan || Math.abs(current.weekResetAt - newest.weekResetAt) > HOUR_MS))) {
        recent.push(current);
        changed = true;
      }
      if (record && changed && recent.length === 0) {
        this.values.delete(key);
        this.expirations.delete(key);
      } else if (record && changed) {
        this.values.set(key, JSON.stringify(recent));
        this.expirations.set(key, this.nowMs + Math.max(1, recent.at(-1).observedAtMs - cutoff));
      }
      const sample = current ?? recent.findLast(entry => entry.observedAtMs <= now);
      if (!sample || (!current && plan && sample.plan && sample.plan !== plan)) return [];
      const samples = [...recent.filter(entry => entry.observedAtMs < sample.observedAtMs), sample];
      const measure = ({ windowMs }) => {
        const outside = sample.observedAtMs <= now - windowMs;
        const from = (outside ? sample.observedAtMs : now) - windowMs;
        let used = 0;
        let start;
        let partial = false;
        let previous = samples[0];
        let joined = previous.verifiedOpening === true && previous.observedAtMs >= from;
        let resetGap = false;
        let peak = previous.weekUsedPercent;
        for (const entry of samples.slice(1)) {
          const shift = entry.weekResetAt - previous.weekResetAt;
          const at = entry.observedAtMs;
          const before = previous.observedAtMs;
          if ((entry.plan && previous.plan && entry.plan !== previous.plan) || shift < -HOUR_MS) {
            start = undefined;
            used = 0;
            partial = resetGap = false;
            joined = entry.verifiedOpening === true && at >= from;
            peak = entry.weekUsedPercent;
          } else if (shift > HOUR_MS || previous.weekUsedPercent - entry.weekUsedPercent >= REFILL_DROP_POINTS) {
            if (at > from) resetGap = true;
            peak = entry.weekUsedPercent;
          } else {
            if (at > from) {
              const observedStart = Math.max(before, from);
              start ??= observedStart;
              partial ||= before < from && at - before > 2 * SAMPLE_SPACING_MS;
              used += Math.max(0, entry.weekUsedPercent - peak) * (at - observedStart) / (at - before);
            }
            peak = Math.max(peak, entry.weekUsedPercent);
          }
          previous = entry;
        }
        const elapsed = sample.observedAtMs - start;
        if (!(elapsed > 0)) return [];
        const complete = current && !outside && !partial && !resetGap && (joined || start - from <= SAMPLE_SPACING_MS) && sample.weekResetAt > now;
        return [String(used), elapsed, complete ? 1 : 0, sample.observedAtMs, outside ? 1 : 0, resetGap ? 1 : 0, joined ? 1 : 0];
      };
      return Object.values(PACE_WINDOWS).map(measure);
    }
    if (script.includes("AIMGR_OTHER_PROVIDER_RECORDS_V1")) {
      const result = [];
      const [prefix, ...excluded] = args;
      for (const recordKey of this.sets.get(key) ?? []) {
        if (excluded.some((provider) => recordKey.startsWith(`${prefix}${provider}:`))) continue;
        const raw = this.values.get(recordKey);
        if (raw && !excluded.includes(JSON.parse(raw).provider)) result.push(raw);
      }
      return result;
    }
    if (script.includes("AIMGR_API_BUDGET_METADATA_V1")) {
      return keys.flatMap((index, i) => [...(this.sets.get(index) ?? [])].flatMap((recordKey) => {
        const raw = this.values.get(recordKey);
        if (!raw) return [];
        const { provider, label, createdAt, identity, budget, gemini, reading, projectSpend } = JSON.parse(raw);
        if (provider !== args[i] || recordKey !== `${args.at(-1)}${provider}:${label}`) throw new Error("Invalid API budget index.");
        return [JSON.stringify({ provider, label, createdAt, keyHint: identity.keyHint, budget, gemini, reading, projectSpend })];
      }));
    }
    if (script.includes("AIMGR_API_ADMIN_STATUS_V1")) {
      return keys.map((recordKey) => {
        const apiKey = JSON.parse(this.values.get(recordKey) ?? "null")?.credential?.apiKey;
        return typeof apiKey === "string" && apiKey.length ? 1 : 0;
      });
    }
    if (script.includes("AIMGR_API_CREDENTIAL_WRITE_V1")) {
      const [action, payload, createdAt, observedAt] = args;
      const value = JSON.parse(payload);
      const current = JSON.parse(this.values.get(key) ?? "null");
      const [recordKey, globalIndex, providerIndex, agyIndex] = keys;
      if (action === "create") {
        if (current || this.sets.get(agyIndex)?.has(value.label) || [...(this.sets.get(globalIndex) ?? [])]
          .some((other) => other.endsWith(`:${value.label}`) && this.values.has(other))) return "duplicate_label";
        if (value.provider === "gemini-api" && [...(this.sets.get(providerIndex) ?? [])].some(other =>
          JSON.parse(this.values.get(other) ?? "null")?.gemini.project === value.gemini.project)) return "duplicate_project";
      } else if (action === "admin") {
        if (current) {
          current.credential = value.credential;
          current.identity = value.identity;
        }
      } else {
        if (!current) return "missing";
        if (current.createdAt !== createdAt) return "scope_changed";
        const { budget } = current;
        switch (action) {
          case "remove":
            this.values.delete(recordKey);
            this.sets.get(globalIndex)?.delete(recordKey);
            this.sets.get(providerIndex)?.delete(recordKey);
            return "written";
          case "rotate":
            current.credential.apiKey = value.apiKey;
            current.identity.keyFingerprint = value.keyFingerprint;
            current.identity.keyHint = value.keyHint;
            break;
          case "budget": budget.dollars = value; break;
          case "limit":
            budget.providerLimit = value;
            budget.providerLimitCheckedAt = value === null ? null : observedAt;
            break;
          case "may-go-past": budget.mayGoPast = value; break;
          case "browser-profile":
            if (value === null) delete current.gemini.browserProfile;
            else current.gemini.browserProfile = value;
            break;
          case "gemini-reading":
            if (current.reading?.readAt >= value.reading.readAt) return "written";
            current.reading = value.reading;
            current.projectSpend = value.projectSpend;
            break;
          case "spend":
            if (["scopeType", "scopeId", "startDate", "currency"].some((field) => budget[field] !== value[field])) {
              return "scope_changed";
            }
            if (budget.spend?.readAt >= value.spend.readAt) return ["newer_spend", JSON.stringify(budget.spend)];
            budget.spend = value.spend;
            break;
          default: throw new Error("Invalid API key operation.");
        }
      }
      const record = current ?? value;
      if (!record.updatedAt || record.updatedAt < observedAt) record.updatedAt = observedAt;
      record.updatedBy = "aimgr-cli";
      record.version = (current?.version ?? 0) + 1;
      this.values.set(recordKey, JSON.stringify(record));
      this.sAdd(globalIndex, recordKey);
      this.sAdd(providerIndex, recordKey);
      return "written";
    }
    if (script.includes("AIMGR_CLAUDE_METADATA_READ_V1")) {
      const result=[];
      for(const recordKey of this.sets.get(key) ?? []) {
        const raw=this.values.get(recordKey); if(!raw) continue;
        const item=JSON.parse(raw);
        if(item.provider!==args[1] || typeof item.label!=="string" || recordKey!==args[0]+item.label) throw new Error("invalid Claude metadata index");
        const p=item.policy ?? {},i=item.identity ?? {};
        result.push({provider:item.provider,label:item.label,version:item.version,identity:{accountUuid:i.accountUuid,emailAddress:i.emailAddress,organizationUuid:i.organizationUuid},policy:{egress:p.egress,expect:p.expect,browser:p.browser,pool:p.pool}});
      }
      return JSON.stringify(result);
    }
    if(script.includes("AIMGR_CLAUDE_METADATA_ENSURE_V1")) {
      const next=JSON.parse(args[0]),i=next.identity;
      for(const recordKey of this.sets.get(keys[2]) ?? []) {
        const raw=this.values.get(recordKey); if(!raw) continue;
        const item=JSON.parse(raw);
        if(item.label!==next.label && item.identity?.accountUuid===i.accountUuid && item.identity?.organizationUuid===i.organizationUuid) return "duplicate_identity";
      }
      const raw=this.values.get(key);
      if(raw) {
        const item=JSON.parse(raw),old=item.identity ?? {};
        if(old.accountUuid && (old.accountUuid!==i.accountUuid || old.organizationUuid!==i.organizationUuid)) return "identity_conflict";
        if(item.policy?.egress?.profileRef!==next.policy?.egress?.profileRef)return "policy_conflict";
        if(item.policy?.expect?.email && item.policy.expect.email.toLowerCase()!==i.emailAddress.toLowerCase()) return "identity_conflict";
        item.identity=i;item.version=(item.version ?? 0)+1;item.updatedAt=next.updatedAt;await this.set(key,JSON.stringify(item));return "unchanged";
      }
      await this.set(key,args[0]);await this.sAdd(keys[1],key);await this.sAdd(keys[2],key);return "created";
    }
    if(script.includes("AIMGR_CLAUDE_EGRESS_V1")) {
      const raw=this.values.get(key);if(!raw)return "missing";
      const item=JSON.parse(raw);if(item.version!==Number(args[0]))return "stale";
      item.policy={...item.policy,egress:JSON.parse(args[1])};item.version+=1;await this.set(key,JSON.stringify(item));return "ok";
    }
    if (script.includes("AIMGR_CODEX_METADATA_READ_V1")) {
      const result = [];
      for (const recordKey of this.sets.get(key) ?? []) {
        const raw = this.values.get(recordKey);
        if (!raw) continue;
        const item = JSON.parse(raw);
        if (item.provider !== args[1] || typeof item.label !== "string" || recordKey !== args[0] + item.label) {
          throw new Error("invalid Codex metadata index");
        }
        const policy = item.policy ?? {};
        result.push({ label: item.label, accountId: item.identity?.accountId,
          memberBinding: this.values.get(targetKey)?.[item.label],
          policy: { egress: policy.egress, expect: policy.expect, browser: policy.browser, pool: policy.pool } });
      }
      return JSON.stringify(result);
    }
    if (script.includes("AIMGR_CODEX_METADATA_CREATE_V1")) {
      const raw = this.values.get(key);
      if (raw) {
        const current = JSON.parse(raw);
        return current.provider === args[1] && current.label === args[2] && current.identity?.accountId === args[3]
          ? "unchanged" : "identity_conflict";
      }
      await this.set(key, args[0]);
      await this.sAdd(keys[1], key); await this.sAdd(keys[2], key);
      return "created";
    }
    if (script.includes("AIMGR_CREDENTIAL_LEASE_RENEW_OR_REACQUIRE_V1")) {
      const owner = this.values.get(key);
      if (owner !== undefined && owner !== args[0]) return 0;
      this.values.set(key, args[0]);
      this.expirations.set(key, this.nowMs + Number(args[1]));
      return 1;
    }
    if (script.includes("AIMGR_CREDENTIAL_LEASE_RENEW_V1")) {
      if (this.values.get(key) !== args[0]) return 0;
      this.expirations.set(key, this.nowMs + Number(args[1]));
      return 1;
    }
    if (script.includes("AIMGR_CREDENTIAL_LEASE_RELEASE_V1")) {
      if (this.values.get(key) !== args[0]) return 0;
      return this.del(key);
    }
    if (script.includes("AIMGR_CREDENTIAL_LEASE_GUARDED_DELETE_V1")) {
      this.expireIfNeeded(targetKey);
      if (this.values.get(key) !== args[0]) return 0;
      if (this.values.get(targetKey) !== args[1]) return -1;
      return this.del(targetKey);
    }
    if (script.includes("AIMGR_WORK_LAUNCH_CLAIM_V1")) {
      const expiresAt = Number(args[0]);
      if (expiresAt <= this.nowMs) return -1;
      const result = await this.set(key, args[1], { condition: "NX",
        expiration: { type: "PX", value: expiresAt - this.nowMs } });
      return result === "OK" ? 1 : 0;
    }
    if (script.includes("AIMGR_WORK_LAUNCH_RELEASE_UNSUBMITTED_V1")) {
      if (this.values.get(key) !== args[0]) return 0;
      return this.del(key);
    }
    throw new Error("Unsupported fake Redis script.");
  }

  async watch() {
    return "OK";
  }

  async unwatch() {
    return "OK";
  }

  multi() {
    const ops = [];
    const client = this;
    const tx = {
      set(key, value) {
        ops.push(["set", key, value]);
        return tx;
      },
      sAdd(key, member) {
        ops.push(["sAdd", key, member]);
        return tx;
      },
      async exec() {
        const results = [];
        for (const [op, key, value] of ops) {
          results.push(op === "set" ? await client.set(key, value) : await client.sAdd(key, value));
        }
        return results;
      },
    };
    return tx;
  }
}
