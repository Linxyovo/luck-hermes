"""Loss runner. Only invoked by an explicit user action, never by the status probe."""
import importlib.util
import json
from datetime import date, datetime, timedelta
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

if __package__:
    from .loss_status_reader import STOP_COUNTS, check_stop_day, event_date_errors, repeated_material
else:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from loss_status_reader import STOP_COUNTS, check_stop_day, event_date_errors, repeated_material


class Blocked(Exception):
    pass


def _format_error(exc, limit=180):
    text = str(exc or "")
    text = re.sub(r"\x1b\[[0-9;?]*[ -/]*[@-~]", "", text)
    text = re.sub(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", "[email]", text)
    text = re.sub(r"(?i)\bBearer\s+\S+", "Bearer [redacted]", text)
    text = re.sub(r"\bya29\.[A-Za-z0-9._-]+", "[redacted]", text)
    text = re.sub(r"\b1//[A-Za-z0-9._-]+", "[redacted]", text)
    text = re.sub(r"\bAIza[A-Za-z0-9_-]+", "[redacted]", text)
    text = re.sub(
        r"""(?i)\b(access_token|refresh_token|client_secret|token)\s*[:=]\s*["']?[^\s"',}]+""",
        r"\1=[redacted]",
        text,
    )
    text = re.sub(r"""[A-Za-z]:\\[^\s"'<>|]+""", "[path]", text)
    text = re.sub(r"""/(?:Users|home|tmp|var|etc)/[^\s"'<>|]+""", "[path]", text)
    text = re.sub(r"\b[A-Za-z0-9_-]{32,}\b", "[id]", text)
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) > limit:
        text = text[:limit] + "..."
    name = type(exc).__name__
    return f"{name}: {text}" if text else name


def stage(node, label):
    print(f"[Hermes:{node}] {label}", flush=True)


def load(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def validate(folder, day, shop):
    a, b, loss = [load(folder / name) for name in ("A.json", "B.json", "损耗指标.json")]
    for obj in (a, b, loss):
        if not shop or obj.get("门店") != shop:
            raise Blocked("归档门店不符，已停止")
    month = [day[:8] + "01", day]
    if not (b.get("日期") == loss["day"]["日期"] == [day, day]
            and a.get("日期") == loss["month"]["日期"] == month):
        raise Blocked("结算日期不一致，请核对归档")
    for prefix in ("商品", "有库存", "库存不足", "货物"):
        if not (folder / (prefix + day[-2:] + ".csv")).is_file():
            raise Blocked(prefix + "明细缺失，请检查归档")
    if not material_ready(folder, day):
        raise Blocked("物料归档不完整，禁止写入")
    return event_date_errors(folder, day, strict=True)


def zero_adjustment(folder, day):
    """Only adapt the two counts read by the ledger, never the source or duration."""
    doc = load(folder / "B.json")
    kind = check_stop_day(folder, day, doc)
    if kind == "uncertain":
        raise Blocked("停售指标与明细无法相互印证，请核对单日看板和四类明细，未写入")
    if kind != "zero":
        return None
    changed = False
    for i, card in enumerate(doc["卡片"]):
        lines = card.splitlines()
        if len(lines) >= 2 and lines[0] in STOP_COUNTS and lines[1].strip() in ("-", "—"):
            lines[1] = "0"
            doc["卡片"][i] = "\n".join(lines)
            changed = True
    return doc if changed else None


def material_ready(folder, day):
    return all((folder / f).is_file() and (folder / f).stat().st_size for f in (
        "损耗指标.json", "损耗明细01-"+day[-2:]+".csv", "损耗汇总01-"+day[-2:]+".csv",
        "损耗单日明细"+day[-2:]+".csv"))


def query_material(client, ctx, start, end):
    client.set_date_range(ctx, start, end)
    if not client.wait_loaded(ctx, 30) or client.get_dates(ctx) != [start, end]:
        raise Blocked("物料日期选择未生效，保留断点")
    # The external picker skips search when the dates match. Require a new
    # board response in this frame even when the inputs already look correct.
    fresh = client.ev("""
    new Promise(resolve => {
      const buttons = [...document.querySelectorAll('.filter-button .ant-btn-primary')]
        .filter(b => b.offsetWidth && !b.disabled && /^(搜索|查询)$/.test(b.innerText.replaceAll(' ', '').trim()))
      if (buttons.length !== 1) return resolve(false)
      const t = performance.now()
      const finish = ok => { observer.disconnect(); clearTimeout(timer); resolve(ok) }
      const observer = new PerformanceObserver(list => {
        if (list.getEntries().some(e => e.startTime >= t && e.name.includes('/api/molap/aggregate/previewBoardData')
            && (!e.responseStatus || e.responseStatus === 200))) finish(true)
      })
      const timer = setTimeout(() => finish(false), 15000)
      observer.observe({entryTypes:['resource']})
      buttons[0].click()
    })
    """, ctx)
    if not fresh:
        raise Blocked("未确认物料看板返回新查询结果，请检查筛选条件后继续")
    time.sleep(2.5)
    if not client.wait_loaded(ctx, 30) or client.get_dates(ctx) != [start, end]:
        raise Blocked("物料查询未稳定，保留断点")


def material_rates(api, cards):
    labels = ("原料损耗率（剔除去冰少冰）", "原料损耗率")
    rates = []
    for card, label in zip(cards, labels):
        lines = card.splitlines()
        if len(lines) < 2 or lines[0].strip() != label:
            break
        rates.append(api.parse_pct(lines[1]))
    if len(rates) != 2 or None in rates:
        raise Blocked("物料未出账或损耗率缺失，保留断点")
    return rates


def refresh_material(api, folder, day):
    client = api.CompassCDP()
    try:
        ctx = client.open_board("运营-物料看板", "原料损耗率")
        report = {"门店": api.SHOP}
        for key, start in (("day", day), ("month", day[:8]+"01")):
            query_material(client, ctx, start, day)
            h, rows = client.read_table(ctx, "门店损耗率明细", 17)
            cards = client.get_cards(ctx)
            rates = material_rates(api, cards)
            if (len(rows) != 1 or len(rows[0]) != 17 or rows[0][4] != api.SHOP
                    or rates != [api.parse_pct(v) for v in rows[0][5:7]]):
                raise Blocked("物料卡片与门店汇总不符，保留断点")
            report[key] = {"日期": [start, day], "卡片": cards[:2]}
            if key == "month":
                api.write_csv(folder / ("损耗汇总01-"+day[-2:]+".csv"), h, rows, quote_all=True)
            h, rows = client.read_table(ctx, "门店原料损耗明细", 18)
            if (not rows or any(len(r) != 18 or r[5] != api.SHOP for r in rows)
                    or client.get_dates(ctx) != [start, day] or material_rates(api, client.get_cards(ctx)) != rates):
                raise Blocked("物料明细范围不符，保留断点")
            prefix = "损耗单日明细" if key == "day" else "损耗明细01-"
            api.write_csv(folder / (prefix+day[-2:]+".csv"), h, rows, quote_all=True)
            api.build_top15_csv(folder / ("损耗单日Top15.csv" if key == "day" else "损耗Top15.csv"), h, rows)
        (folder / "损耗指标.json").write_text(json.dumps(report, ensure_ascii=False), encoding="utf8")
    finally:
        client.close()


def source_for(root, day, shop):
    found = []
    for path in (root / "compass_audit").glob("*/B.json"):
        if not path.parent.name.endswith((date.fromisoformat(day) + timedelta(days=1)).strftime("%Y%m%d")):
            continue
        b = load(path)
        if b.get("日期") == [day, day] and b.get("门店") == shop:
            found.append(path.parent)
    if len(found) != 1:
        raise Blocked("找不到唯一匹配的昨日归档，请核对目录或明确选择重新采集")
    return found[0]


def refresh_stop(api, folder, day):
    """Force a read even if the picker already displays the desired date."""
    client = api.CompassCDP()
    try:
        ctx = client.open_board("运营-停售看板", "停售门店数量")
        for key, start, end in (("C", day[:8]+"01", (date.fromisoformat(day)+timedelta(days=1)).isoformat()),
                                ("A", day[:8]+"01", day), ("B", day, day)):
            unchanged = client.get_dates(ctx) == [start, end]
            client.set_date_range(ctx, start, end)
            if client.get_dates(ctx) != [start, end]:
                raise Blocked("停售日期选择未生效")
            if unchanged:
                client.ev("document.querySelector('.filter-button .ant-btn-primary').click()", ctx)
                time.sleep(3)
                client.wait_loaded(ctx, 30)
            cards = client.get_cards(ctx)
            if not cards or client.get_dates(ctx) != [start, end]:
                raise Blocked("停售卡片未就绪")
            obj = {"日期": [start,end], "门店": api.SHOP, "上下市状态": client.get_listing_status(ctx),
                   "采集时间": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                   "卡片": cards[:7], "全部卡片": cards}
            (folder / (key+".json")).write_text(json.dumps(obj, ensure_ascii=False), encoding="utf8")
        for prefix, tab, cols in (("商品","门店停售明细",13), ("货物","货物停售明细",4),
                                  ("有库存","有库存停售明细",10), ("库存不足","库存不足停售明细",10)):
            header, rows = client.read_table(ctx, tab, cols)
            if (client.get_dates(ctx) != [day,day] or len(header) != cols
                    or (prefix != "货物" and "停售时间" not in header)
                    or ("门店" in header and any(row[header.index("门店")] != api.SHOP for row in rows))):
                raise Blocked("停售补采范围或表头异常，已停止")
            api.write_csv(folder / (prefix+day[-2:]+".csv"), header, rows, quote_all=True)
    finally:
        client.close()


def run(day, node, cache, root, api, execute):
    ledger = root / "sync_loss_stopsale_ledger.py"
    collect = root / "run_daily_loss_stopsale.py"
    run_day = date.fromisoformat(day) + timedelta(days=1)
    if run_day.day == 1:
        return 10
    force_material = node == "repair_material"
    if force_material:
        node = "summarize_ledger"
    if node == "collect_compass":
        stage(node, "采集指南针")
        result = execute(collect, "--date", run_day.isoformat(), "--no-sync")
        if result:
            return result
        node = "summarize_ledger"
    if node == "summarize_ledger":
        stage(node, "复核本地归档")
    if cache.is_file():
        name = load(cache)["archive"]
        if not name.startswith("verified-") or Path(name).name != name:
            raise Blocked("断点归档无效")
        folder = cache.parent / name
        if folder.resolve().parent != cache.parent.resolve():
            raise Blocked("断点归档越界")
    else:
        folder = source_for(root, day, api.SHOP)
    prior = None
    if not day.endswith("-01"):
        try:
            prior = source_for(root, (run_day - timedelta(days=2)).isoformat(), api.SHOP)
        except Blocked:
            prior = None  # Prior day archive may legitimately be absent (e.g. closed/unbilled).
        except (ValueError, OSError) as exc:
            print("前日归档不可读，已跳过跨日查重 · " + _format_error(exc), flush=True)
    missing_material = node == "summarize_ledger" and not material_ready(folder, day)
    errors = event_date_errors(folder, day, strict=True) if missing_material else validate(folder, day, api.SHOP)
    repair = force_material or missing_material or repeated_material(folder, day, prior)
    adjust = None if errors or repair else zero_adjustment(folder, day)
    if errors or repair or adjust:
        if node == "refresh_snapshot":
            raise Blocked("归档日期已变化，禁止以不同数据刷新快照")
        # Keep the original audit immutable. Use a profile-local verified
        # archive as the stable provenance path for the ledger.
        staging = Path(tempfile.mkdtemp(prefix=f"verified-{run_day:%Y%m%d}-", dir=cache.parent))
        try:
            for path in folder.iterdir():
                if (path.is_file() and not path.is_symlink()
                        and (path.name in ("A.json","B.json","C.json","损耗指标.json","store_kpi_cups.json")
                             or (path.name.startswith("实时停售") and path.suffix == ".json")
                             or (path.name.startswith(("损耗","商品","货物","库存不足","有库存")) and path.suffix == ".csv"))):
                    shutil.copyfile(path, staging / path.name)
            if repair:
                print("重新查询单日与月累计物料，核对门店汇总和明细", flush=True)
                refresh_material(api, staging, day)
                if repeated_material(staging, day, prior):
                    raise Blocked("物料明细仍与其他日期范围完全相同，未写台账，请核对出账")
            if errors:
                print(" / ".join(errors) + "，仅重新查询停售切片，保留已采物料", flush=True)
                refresh_stop(api, staging, day)
            if validate(staging, day, api.SHOP):
                raise Blocked("指南针仍返回非结算日停售数据，请核对出账后继续，未写台账")
            adjusted = zero_adjustment(staging, day)
            if adjusted:
                (staging / "B.json").write_text(json.dumps(adjusted, ensure_ascii=False), encoding="utf8")
                print("已核实零停售 · 单日 SKU / SPU 数按 0 计，平均时长留空，不生成明细", flush=True)
            tmp = cache.with_suffix(".tmp")
            tmp.write_text(json.dumps({"archive":staging.name}), encoding="utf8")
            tmp.replace(cache)
            folder = staging
        except Exception:
            shutil.rmtree(staging, ignore_errors=True)
            raise
    if node != "refresh_snapshot":
        stage("write_ledger", "幂等写入并回读台账")
        result = execute(ledger, "--audit-dir", str(folder), "--no-snapshot")
        if result:
            return result
    stage("refresh_snapshot", "仅刷新 99 快照")
    return execute(ledger, "--audit-dir", str(folder), "--snapshot-only")


def main():
    day, node, cache = sys.argv[1:]
    root = Path.cwd()
    script = root / "run_daily_loss_stopsale.py"
    if node not in ("collect_compass","summarize_ledger","write_ledger","refresh_snapshot","repair_material"):
        raise Blocked("未知断点")
    if "--no-sync" not in script.read_text(encoding="utf8") or not all(
        flag in (root / "sync_loss_stopsale_ledger.py").read_text(encoding="utf8")
        for flag in ("--no-snapshot","--snapshot-only")
    ):
        raise Blocked("业务脚本不支持分阶段运行，已停止")
    spec = importlib.util.spec_from_file_location("external_loss", script)
    api = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(api)
    def execute(file, *args):
        return subprocess.run([sys.executable, "-B", "-u", str(file), *args], cwd=root).returncode
    return run(day, node, Path(cache), root, api, execute)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Blocked as exc:
        print("同步失败 · " + str(exc), file=sys.stderr)
    except Exception as exc:
        print("同步失败 · 请核对归档完整性和指南针登录状态 · " + _format_error(exc), file=sys.stderr)
    sys.exit(1)
