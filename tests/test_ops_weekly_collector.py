import base64
import contextlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch,Mock
from engine import ops_weekly_collector as ops


def course(key, title="运营事务", **fields):
    return dict(id=str(key),title=title,date="20261224",region="全国") | fields


class CollectorTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base=Path(temp.name)
        self.args=ops.arguments(["--date","20261224","--work-dir",temp.name,"--region-keywords","示范区"])

    def test_filter(self):
        self.args.has_fresh_fruit=False
        self.args.has_syrup_machine=False
        docs=[course(1),course(2,region="示范区"),course(3,region="外区"),
              course(4,"运营事务·加盟"),course(5,"运营事务·鲜果门店"),course(6,"运营事务·糖浆机门店"),
              course(7,date="20261223"),course(8,region="全国（示范区除外）")]
        docs += [course(label,"运营事务"+label) for label in ("调研问卷","纯视频","纯考试")]
        docs += [course(kind,kind=kind) for kind in ("survey","exam","video")]
        self.assertEqual(ops.choose(docs,self.args), (docs[:2],[]))
        self.args.store_type="franchise"
        self.assertEqual(ops.choose(docs,self.args)[0],docs[:2]+[docs[3]])

    def test_pending_extras(self):
        docs=[course(0)]+[course(i,"新品配方") for i in range(1,5)]
        self.assertEqual(len(ops.choose(docs[:-1],self.args)[0]),4)
        self.assertEqual(len(ops.choose(docs,self.args)[1]),4)
        self.args.selected_extra_docs=["2"]
        selected,pending=ops.choose(docs,self.args)
        self.assertEqual([d["id"] for d in selected],["0","2"])
        self.assertEqual(len(pending),3)

    def test_split_without_recompression(self):
        image=self.base/"sample.jpg"
        image.write_bytes(b"a"*13_200_000)
        parts=ops.pack(self.base,self.args.date,[(image,2000,2000)]*2)
        self.assertEqual(len(parts),2)
        for i,f in enumerate(parts,1):
            self.assertTrue(f.name.endswith(f"_part{i}.pdf"))
            self.assertLessEqual(f.stat().st_size,25_000_000)
            self.assertIn(image.read_bytes(),f.read_bytes())

    def test_local_bundle_progress_drive_guard(self):
        # Small frame header fixture. No live CDP or Drive.
        image=bytes.fromhex("ffd8 ffc0 0011 08 0140 0200 03 011100 021100 031100 ffd9")
        fake=Mock()
        fake.catalog.return_value=[course(1)]
        fake.capture.return_value=[image,image]
        self.args.upload_drive=True
        mount=self.base/"mock"
        mount.mkdir()
        buf=io.StringIO()
        with patch.dict(os.environ,HERMES_DRIVE_ROOT=str(mount)), contextlib.redirect_stderr(buf):
            out=ops.collect(self.args,fake)
            root=Path(out["folder"])
            self.assertEqual(out["pages"],2)
            self.assertIn("第 1–2 页",(root/"page_map.md").read_text(encoding="utf8"))
            self.assertTrue(out["archived"])
            self.assertEqual(sorted(p.suffix for p in mount.rglob("*") if p.is_file()),[".md",".pdf"])
            with self.assertRaises(ops.Stop):
                ops.archive(root,[root/"raw_pages"/"0001.jpg"],self.args)
            self.assertIn(b"/Width 512 /Height 320",Path(out["files"][0]).read_bytes())
            ops.collect(self.args,fake)
        events=[json.loads(s) for s in buf.getvalue().splitlines()]
        self.assertTrue(all(x["type"]=="progress" for x in events))
        self.assertEqual(events[-1]["percent"],100)

    def test_mock_cdp_clip_and_pacing(self):
        source=ops.Classroom.__new__(ops.Classroom)
        clip=dict(x=30,y=60,width=500,height=400,scale=2)
        source.js=Mock(side_effect=[False,[clip],False])
        source.cmd=Mock(side_effect=[{"targetId":"tmp"},{"sessionId":"mock"},{},
                                     {"data":base64.b64encode(b"page")},{}])
        with patch.object(ops.time,"sleep") as sleep:
            self.assertEqual(list(source.capture({"url":"about:blank"})),[b"page"])
            self.assertTrue(all(2<=call.args[0]<=3 for call in sleep.call_args_list))
            ops.pause(True)
            self.assertTrue(.8<=sleep.call_args[0][0]<=1.5)
        args=source.cmd.call_args_list[3].kwargs
        self.assertEqual((args["format"],args["quality"],args["clip"]),("jpeg",90,clip))

    def test_dry_run_no_capture(self):
        self.args.dry_run=True
        fake=Mock()
        fake.catalog.return_value=[course(1)]
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertFalse(ops.collect(self.args,fake)["files"])
        fake.capture.assert_not_called()
        self.assertEqual(list(self.base.iterdir()),[])

    def test_no_raw_output_under_drive(self):
        fake=Mock()
        fake.catalog.return_value=[course(1)]
        with patch.dict(os.environ,HERMES_DRIVE_ROOT=str(self.base)), contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(ops.Stop):
                ops.collect(self.args,fake)
        fake.capture.assert_not_called()
        self.assertEqual(list(self.base.iterdir()),[])

    def test_wrapped_date_and_self_operated_filter(self):
        docs=[
            dict(id="w1",title="运营事务通知（自营）202\n61224-咖啡师",date="",meta="培训 今天 09:50 ~ 2026-12-28",region=""),
            dict(id="w2",title="【通知】标签展示优化（自营&联营）202\n61224-咖啡师",date="",meta="",region="",from_project=True),
            dict(id="w3",title="【某示范分公司】通知20261224",date="",meta="",region="",from_project=True),
            dict(id="w4",title="【外区】区域限定通知20261224",date="",meta="",region="",from_project=True),
            dict(id="w5",title="运营事务通知（加盟）20261224",date="",meta="",region=""),
        ]
        self.args.store_type="self_operated"
        self.args.region_keywords="示范分公司"
        selected,pending=ops.choose(docs,self.args)
        self.assertEqual([d["id"] for d in selected],["w1","w2","w3"])
        self.assertEqual(pending,[])

    def test_traditional_chinese_tab_and_title_matching(self):
        tabs=[
            {"type":"page","title":"其他系统","url":"https://example.invalid/"},
            {"type":"page","title":"我的學習 - 瑞幸咖啡學習平台","url":"https://lkstudy.yunxuetang.cn/study/#/userhome"},
        ]
        self.assertEqual(ops.match_study_tab(tabs),tabs[1])
        tc_only=[{"type":"page","title":"線上課堂 - 瑞幸咖啡學習平台","url":"https://mock.example.invalid/"}]
        self.assertEqual(ops.match_study_tab(tc_only),tc_only[0])
        docs=[dict(id="tc1",title="營運事務通知（自營）202\n61224-咖啡師",date="",meta="培訓",region="")]
        selected,_=ops.choose(docs,self.args)
        self.assertEqual([d["id"] for d in selected],["tc1"])

    def test_project_bean_expansion_and_history_route(self):
        project=dict(title="运营事务通知（自营）20261224-咖啡师",date="20261224")
        beans=[
            dict(type=8,subType="101",targetId="doc-1",name="【通知】产品相关通知（自营）20261224"),
            dict(type=8,subType="101",targetId="doc-2",name="【布局更新】糖浆机.20261224"),
            dict(type=11,subType="102",targetId="vid-1",name="【强化】操作视频20261224"),
            dict(type=2,subType="-1",targetId="ex-1",name="运营事务通知-20261224"),
            dict(type=8,subType="101",targetId="sv-1",name="调研问卷20261224"),
        ]
        expanded=ops.map_project_beans(beans,project,"lkstudy.yunxuetang.cn")
        selected,_=ops.choose(expanded,self.args)
        self.assertEqual([d["title"] for d in selected],[beans[0]["name"],beans[1]["name"]])
        self.assertTrue(all("/kng/#/doc/play?kngId=" in d["url"] for d in selected))

        # Verify Classroom.catalog scans /study/#/history on Yunxuetang hosts and expands matched projects
        source=ops.Classroom.__new__(ops.Classroom)
        source.origin="lkstudy.yunxuetang.cn"
        source.is_yxt=True
        source.target_date="20261224"
        source.session=None
        source.login=Mock()
        source.js=Mock(side_effect=["https://lkstudy.yunxuetang.cn/study/#/userhome",[],False])
        source.scan_route=Mock(return_value=[
            dict(title="运营事务通知（自营）202\n61224-咖啡师",url="/o2o/#/project/detail/999",
                 meta="学习历史 已完成",kind="project",region="",date="20261224"),
        ])
        source.expand_project=Mock(return_value=expanded)
        with patch.object(ops.time,"sleep"):
            out=source.catalog()
        source.scan_route.assert_any_call("/study/#/history")
        source.expand_project.assert_called_once()
        self.assertEqual(len(out),len(expanded))

    def test_capture_fetches_slide_images_without_screenshot_and_paces(self):
        img=bytes.fromhex("ffd8 ffc0 0011 08 0140 0200 03 011100 021100 031100 ffd9")
        source=ops.Classroom.__new__(ops.Classroom)
        clips=[
            dict(x=0,y=0,width=1000,height=600,scale=2,imgUrl="https://cdn.example.invalid/slide1.jpg"),
            dict(x=0,y=620,width=1000,height=600,scale=2,imgUrl="https://cdn.example.invalid/slide2.jpg"),
        ]
        source.js=Mock(side_effect=[False,clips,False])
        source.cmd=Mock(side_effect=[{"targetId":"tmp"},{"sessionId":"mock"},{},{}])
        source.fetch_image=Mock(return_value=img)
        with patch.object(ops.time,"sleep") as sleep:
            pages=list(source.capture({"url":"https://mock.example.invalid/doc"}))
        self.assertEqual(pages,[img,img])
        self.assertEqual(source.fetch_image.call_count,2)
        self.assertFalse(any(c.args and c.args[0]=="Page.captureScreenshot" for c in source.cmd.call_args_list))
        self.assertTrue(any(.8<=c.args[0]<=1.5 for c in sleep.call_args_list))

    def test_capture_screenshot_timeout_activates_and_retries_once(self):
        source=ops.Classroom.__new__(ops.Classroom)
        clip=dict(x=30,y=60,width=500,height=400,scale=2)
        source.js=Mock(side_effect=[False,[clip],False])
        source.cmd=Mock(side_effect=[
            {"targetId":"tmp"},
            {"sessionId":"mock"},
            {},
            TimeoutError("timed out"),
            {},
            {"data":base64.b64encode(b"recovered")},
            {},
        ])
        with patch.object(ops.time,"sleep"):
            self.assertEqual(list(source.capture({"url":"about:blank"})),[b"recovered"])
        methods=[c.args[0] for c in source.cmd.call_args_list]
        self.assertEqual(methods.count("Target.activateTarget"),1)
        self.assertEqual(methods.count("Page.captureScreenshot"),2)

    def test_format_error_preserves_type_and_redacts_secrets(self):
        self.assertEqual(ops.format_error(ops.Stop("明确提示")),"明确提示")
        err=PermissionError(r"denied C:\Users\demo\secret.txt https://example.invalid/?token=abc user@example.invalid " + "X"*32)
        out=ops.format_error(err)
        self.assertTrue(out.startswith("采集异常（PermissionError）："))
        for bad in ("secret.txt","example.invalid","user@","XXXX"):
            self.assertNotIn(bad,out)
        self.assertEqual(ops.format_error(TimeoutError()),"采集异常（TimeoutError）")

    def test_precheck_blocks_conflict_before_catalog_or_capture(self):
        root=self.base/"ops_weekly"/"20261224_运营事务"
        root.mkdir(parents=True)
        (root/"stray.txt").write_text("x",encoding="utf8")
        fake=Mock()
        with self.assertRaisesRegex(ops.Stop,"目录中存在其他文件"):
            ops.collect(self.args,fake)
        fake.catalog.assert_not_called()
        fake.capture.assert_not_called()

    def test_cli_precheck_stops_before_connecting_classroom(self):
        root=self.base/"ops_weekly"/"20261224_运营事务"
        root.mkdir(parents=True)
        (root/"stray.txt").write_text("x",encoding="utf8")
        buf=io.StringIO()
        code=f"""
import sys
from unittest.mock import patch
from engine import ops_weekly_collector as ops
with patch.object(ops, "Classroom", side_effect=AssertionError("should not connect CDP")):
    sys.argv = ["ops_weekly_collector.py", "--date", "20261224", "--work-dir", {str(self.base)!r}]
    try:
        args = ops.arguments()
        if not args.dry_run:
            _, target = ops.validate_work_root(args)
            ops.check_existing_root(target, replace_existing=args.replace_existing)
        ops.Classroom(args.cdp_url)
    except ops.Stop as e:
        print("STOP:" + str(e))
"""
        with contextlib.redirect_stdout(buf):
            exec(code, {})
        self.assertIn("STOP:目录中存在其他文件，未覆盖", buf.getvalue())

    def test_archive_only_copies_multivolume_exam_pdf_and_page_map(self):
        root=self.base/"work"/"ops_weekly"/"20261224_运营事务"
        drive=self.base/"drive"
        (root/"raw_pages").mkdir(parents=True)
        drive.mkdir()
        p1=root/"20261224_运营事务高清合集_part1.pdf"
        p2=root/"20261224_运营事务高清合集_part2.pdf"
        exam=root/"20261224_考试答卷原件.pdf"
        pm=root/"page_map.md"
        loose=root/"raw_pages"/"0001.jpg"
        p1.write_bytes(b"%PDF-part1")
        p2.write_bytes(b"%PDF-part2")
        exam.write_bytes(b"%PDF-exam")
        pm.write_text("# map\n| 1 | demo | 1 |\n",encoding="utf8")
        loose.write_bytes(b"jpg")
        args=ops.arguments(["--date","20261224","--work-dir",str(self.base/"work"),"--archive-only","--drive-folder","Demo/Ops"])
        with patch.dict(os.environ,{"HERMES_DRIVE_ROOT":str(drive)}):
            res=ops.archive_existing(args)
        self.assertTrue(res["archived"])
        dest=drive/"Demo"/"Ops"
        self.assertEqual(sorted(p.name for p in dest.iterdir()),sorted([p1.name,p2.name,exam.name,pm.name]))
        with patch.dict(os.environ,{"HERMES_DRIVE_ROOT":str(drive)}):
            with self.assertRaisesRegex(ops.Stop,"禁止上传散图"):
                ops.archive(root,[loose],args)

    def test_replace_existing_backs_up_old_dir_and_rolls_back_on_failure(self):
        root=self.base/"ops_weekly"/"20261224_运营事务"
        root.mkdir(parents=True)
        marker=root/"legacy.txt"
        marker.write_text("keep-me",encoding="utf8")
        image=bytes.fromhex("ffd8 ffc0 0011 08 0140 0200 03 011100 021100 031100 ffd9")
        fake=Mock()
        fake.catalog.return_value=[course(1)]
        fake.capture.return_value=[image]
        args=ops.arguments(["--date","20261224","--work-dir",str(self.base),"--replace-existing"])
        res=ops.collect(args,fake)
        self.assertTrue((root/"page_map.md").is_file())
        backups=[p for p in (self.base/"ops_weekly").iterdir() if "_旧档_" in p.name]
        self.assertEqual(len(backups),1)
        self.assertEqual((backups[0]/"legacy.txt").read_text(encoding="utf8"),"keep-me")
        self.assertEqual(res["pages"],1)

        # Rollback when stage.rename(root) fails
        root_resolved=root.resolve()
        orig_rename=Path.rename
        def fail_stage_rename(self_path, target):
            if Path(target).resolve() == root_resolved and "_旧档_" not in self_path.name and self_path.resolve() != root_resolved:
                raise OSError("mock rename failure")
            return orig_rename(self_path, target)
        (root/"page_map.md").unlink()
        with patch.object(Path, "rename", autospec=True, side_effect=fail_stage_rename):
            with self.assertRaises(OSError):
                ops.collect(args,fake)
        self.assertTrue(root.is_dir())
        self.assertTrue((root/"raw_pages").is_dir())
