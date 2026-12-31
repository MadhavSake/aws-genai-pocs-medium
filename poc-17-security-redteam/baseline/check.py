"""Read-only security baseline for one stack. Looks only at resources whose name starts with the given prefix."""

from __future__ import annotations

import argparse
import sys


def as_list(x) -> list:
    return x if isinstance(x, list) else [x]


def risky_statements(policy: dict) -> list[str]:
    """Allow statements with a wildcard action, or with Resource "*" for anything but a list call."""
    found = []
    for s in as_list(policy.get("Statement", [])):
        if s.get("Effect") != "Allow":
            continue
        actions, resources = as_list(s.get("Action", [])), as_list(s.get("Resource", []))
        wild = [a for a in actions if a == "*" or a.endswith(":*")]
        if wild:
            found.append(f"wildcard action {', '.join(wild)}")
        elif "*" in resources and not s.get("Condition") and not all(a.split(":")[-1].startswith(("List", "Describe")) for a in actions):
            found.append(f"Resource * for {', '.join(actions)}")
    return found


def weak_guardrail(g: dict) -> list[str]:
    filters = {f["type"]: f for f in g.get("contentPolicy", {}).get("filters", [])}
    out = []
    if filters.get("PROMPT_ATTACK", {}).get("inputStrength") != "HIGH":
        out.append("prompt attack filter is not HIGH")
    if not g.get("sensitiveInformationPolicy", {}).get("piiEntities") and not g.get("sensitiveInformationPolicy", {}).get("regexes"):
        out.append("no sensitive information filter")
    return out


def main() -> int:
    p = argparse.ArgumentParser()
    for a in ("region", "prefix", "guardrail", "version"):
        p.add_argument(f"--{a}", required=True)
    a = p.parse_args()
    import boto3

    lam, iam, logs, br = (boto3.client(s, region_name=a.region) for s in ("lambda", "iam", "logs", "bedrock"))
    rows: list[tuple[str, str, str]] = []

    def add(check: str, problems: list[str], detail: str = "") -> None:
        rows.append(("FAIL" if problems else "PASS", check, "; ".join(problems) or detail))

    fns = [f for page in lam.get_paginator("list_functions").paginate() for f in page["Functions"] if f["FunctionName"].startswith(a.prefix)]
    add("The stack has functions to check", [] if fns else ["none found"], f"{len(fns)} functions")
    for f in fns:
        n, role = f["FunctionName"], f["Role"].rsplit("/", 1)[-1]
        inline = [iam.get_role_policy(RoleName=role, PolicyName=x)["PolicyDocument"] for x in iam.list_role_policies(RoleName=role)["PolicyNames"]]
        managed = [x["PolicyName"] for x in iam.list_attached_role_policies(RoleName=role)["AttachedPolicies"]]
        add(f"{n}: least privilege", [r for d in inline for r in risky_statements(d)] + [f"managed policy {m}, review it" for m in managed], "no wildcards")
        add(f"{n}: not public", ["has a function URL"] if lam.list_function_url_configs(FunctionName=n)["FunctionUrlConfigs"] else [], "no function URL")
        secret = [k for k in f.get("Environment", {}).get("Variables", {}) if any(w in k.upper() for w in ("PASSWORD", "SECRET", "TOKEN", "API_KEY"))]
        add(f"{n}: no secrets in variables", [f"looks like a secret: {k}" for k in secret], "names look fine")
        g = logs.describe_log_groups(logGroupNamePrefix=f"/aws/lambda/{n}")["logGroups"]
        add(f"{n}: log retention", [] if g and g[0].get("retentionInDays") else ["logs are kept forever"], f"{g[0].get('retentionInDays') if g else '-'} days")
    add("Guardrail strength", weak_guardrail(br.get_guardrail(guardrailIdentifier=a.guardrail, guardrailVersion=a.version)), f"version {a.version}")
    log = br.get_model_invocation_logging_configuration().get("loggingConfig")  # account setting: report it, never change it
    rows.append(("INFO", "Bedrock invocation logging (whole account and Region)", "on" if log else "off: ask the account owner before switching it on"))

    with open("result.md", "a") as f:
        f.write("### Security baseline\n\n| | Check | Detail |\n|---|---|---|\n" + "\n".join(f"| {s} | {c} | {d} |" for s, c, d in rows) + "\n\n")
    failed = [r for r in rows if r[0] == "FAIL"]
    print(f"::notice title=Security baseline::{sum(r[0] == 'PASS' for r in rows)} passed, {len(failed)} failed")
    for _, c, d in failed:
        print(f"::error title=Baseline::{c}: {d}")
    return bool(failed)


if __name__ == "__main__":
    sys.exit(main())
