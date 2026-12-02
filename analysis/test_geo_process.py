import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from openpyxl import Workbook, load_workbook

import geo_process as geo


class ExportTest(unittest.TestCase):
    def test_subsheet_review_and_progress_from_repeated_cached_answers(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "input.json"
            record = dict(dataType="基线诊断", questionSetType="核心问题", startedAt=None,
                          finishedAt=None, platform="豆包", question="同一问题", answer="甲品牌和乙品牌",
                          searchUrls=[], citationUrls=[], conversationUrl=None, batchId=7, runNumber=1, answerId=81)
            source.write_text(json.dumps({"schemaVersion": 5, "records": [record,
                dict(record, runNumber=2, answerId=82)]}), encoding="utf-8")
            book, groups = geo.load_seegeo_json(source)
            result = (["甲品牌", "乙品牌"], 0, 0, 1, "测试依据", [], True, True, [],
                      {"顺序": "候选的推荐证据未在原文找到。"})
            opts = {"endpoint": "https://test.maas.aliyuncs.com"}
            events = []
            def progress(phase, done):
                events.append((phase, done))
            cache = Path(directory) / "cache.sqlite"
            with patch.object(geo, "analyze", return_value=result) as analyze:
                answers = geo.analyze_all(groups, "甲品牌", (), opts, cache, progress)
                geo.analyze_all(groups, "甲品牌", (), opts, cache, progress)
                self.assertEqual(analyze.call_count, 1)
            self.assertEqual(events, [("analyzing", 0), ("analyzing", 2), ("analyzing", 2)])
            _, pending = geo.populate_questions(book, book.active, groups, answers, "甲品牌", True)
            self.assertEqual(pending, 0)
            overview, detail, _, _, index = book.worksheets
            self.assertEqual(overview["H7"].value, "=$C$2")
            self.assertEqual(index.title, "汇总索引")
            self.assertEqual(index.sheet_state, "hidden")
            self.assertNotIn("待复核明细", [row[0] for row in overview.values])
            self.assertFalse(any(row[0] == "本题第几次" for row in detail.values))
            self.assertEqual([detail[f"{col}8"].value for col in "EGI"], [0,2,0])
            self.assertEqual(len(detail.data_validations.dataValidation),3)
            self.assertIn(detail.title, index["A2"].value)
            self.assertEqual(geo.RED.bgColor.rgb, "FFFFC7CE")

    def test_douyin_share_and_note_match_by_exact_work_id_without_double_counting(self):
        work = "1234567890123456789"
        note = f"https://www.douyin.com/note/{work}"
        share = f"https://www.iesdouyin.com/share/video/{work}/?source=share"
        other = f"https://example.org/video/{work}"
        self.assertEqual(geo.douyin_work_id(note), work)
        self.assertEqual(geo.douyin_work_id(share), work)
        self.assertIsNone(geo.douyin_work_id(other))
        self.assertIsNone(geo.douyin_work_id(f"https://douyin.com.example.org/note/{work}"))
        self.assertIsNone(geo.douyin_work_id(f"https://www.douyin.com/note/{work}/other"))
        self.assertIsNone(geo.douyin_work_id("https://v.douyin.com/example/"))

        workbook = Workbook()
        index = geo.write_publication_sources(workbook, [note])
        extractor = geo.TLDExtract(cache_dir=None, suffix_list_urls=())
        def search(*urls):
            return [("\n".join(urls),), (None,), (None,)]
        counts, hits = geo.write_search_index(index, [search(share, note, other), search(note)], extractor, {})
        self.assertEqual(sum(counts.values()), 4)
        self.assertEqual(hits, "SUM('信源索引'!B2:B5)")
        self.assertIn(f'"https://douyin.com/note/{work}"', index["B2"].value)
        self.assertIn(f'"https://iesdouyin.com/share/video/{work}"', index["B2"].value)
        self.assertLess(len(index["B2"].value), 8192)
        self.assertEqual(index["B3"].value, 0)
        self.assertIn("EXACT(A4", index["B4"].value)
        self.assertEqual(index["B5"].value, "=B2")

    def test_ranked_catalog_and_question_order(self):
        names = ["测试品牌", "首选", "第二", *[f"竞对{i:02}" for i in range(12)]]
        typical = (names, 0, 0, 1, "", ["首选", "第二"], False, True, [], {})
        incomplete = (["竞对10", "竞对11"], 0, 0, 0, "", ["竞对11"], True, True, [], {"顺序":"缺少证据"})
        results = [typical, typical, typical, incomplete, typical]
        root, catalog = geo.brand_catalog(results, "测试品牌")
        ranked = geo.rank_competitors(catalog, root, results)
        self.assertEqual([label for _, label in ranked], ["测试品牌", "第二", "首选", "竞对11", "竞对10",
                                                        *[f"竞对{i:02}" for i in range(6)]])
        self.assertEqual(len(geo.rank_competitors(catalog[:3], root, results)), 3)

        def source(question, label, body, legacy=False, current=None):
            values = ["基线诊断", label, None, None, "豆包", question, body, None, None, None]
            return geo.SourceRow([(value, "s", None, None) for value in (values[5:] if legacy else values)],
                                 {"currentQuestionSetType":current})

        rows = [source("非核心", "非核心问题", "a"), source("混合", "非核心问题", "b", current="非核心问题"),
                source("未分类", None, "c"), source("核心", "核心问题", "d"),
                source("混合", "核心问题", "e", current="非核心问题")]
        self.assertEqual(geo.question_priority((True, [source("旧版", None, "x", legacy=True)])), 2)
        self.assertEqual(geo.question_priority((True,[source("重复", "非核心问题", "f"),
            source("重复", "非核心问题", "g"),source("重复", "核心问题", "h")])),1)
        self.assertEqual(geo.question_priority((True,[source("冲突", "非核心问题", "f", current="核心问题"),
            source("冲突", "核心问题", "g", current="非核心问题")])),2)
        for col, prefix in ((-3,"search"),(-2,"citation")):
            domains = [f"https://{prefix}{i:02}.com/page" for i in range(12)]
            rows[0][col] = ("\n".join(domains), "s", None, None)
            rows[1][col] = (domains[-1], "s", None, None)
        book = Workbook()
        book.active.append(geo.SOURCE_HEADERS)
        geo.populate_questions(book, book.active, geo.group_rows(rows), dict(zip("abcde", results)), "测试品牌")
        self.assertEqual(book.sheetnames, ["总览", "01 核心", "02 非核心", "03 混合", "04 未分类", "已投放信源", "信源索引", "汇总索引"])
        self.assertEqual([book["03 混合"][f"B{row}"].value for row in (2,3)], ["非核心问题","核心问题"])
        self.assertEqual(book["总览"]["A16"].value, ranked[-1][1])
        self.assertIsNone(book["总览"]["A17"].value)
        overview = book["总览"]
        self.assertEqual(overview["H1"].value, "投放信源引用占比")
        self.assertIsNone(overview["I1"].value)
        self.assertIn("汇总索引", overview["H2"].value)
        header = next(row[0].row for row in overview.iter_rows() if row[0].value == "子表编号")
        self.assertEqual(overview.cell(header, 11).value, "前十搜索信源占比")
        for number, sheet in enumerate(book.worksheets[1:5],1):
            row = header + number
            caption = overview[f"A{row}"]
            self.assertEqual(caption.value, f"{number:02d}")
            self.assertEqual(caption.hyperlink.location, f"'{sheet.title}'!A1")
            self.assertEqual(overview[f"B{row}"].value, sheet.title[3:])
            self.assertEqual(overview[f"C{row}"].value, ["核心问题","非核心问题","非核心问题","未分类"][number-1])
            tail = next(c[0].row for c in sheet.iter_rows() if c[0].value=="品牌及竞对汇总")
            self.assertEqual(overview[f"D{row}"].value, f"='{sheet.title}'!C{tail}")
            self.assertEqual([overview.cell(row,c).value for c in range(5,11)],
                             [f"='{sheet.title}'!{letter}{tail+2}" for letter in "GCEBID"])
            self.assertEqual(overview[f"J{row}"].number_format, "0.0%")
        for label, prefix in (("搜索","search"),("正文引用","citation")):
            sources = [row for row in book["总览"].values if row[0] == label]
            self.assertEqual(len(sources),10)
            self.assertEqual([row[1] for row in sources],
                             [f"{prefix}11.com",*[f"{prefix}{i:02}.com" for i in range(9)]])
            self.assertTrue(all(row[3] == 13 for row in sources))
        for leaf in book.worksheets[1:5]:
            table = next(row[0].row for row in leaf.iter_rows() if row[0].value == "品牌及竞对汇总") + 1
            self.assertEqual([leaf.cell(row,1).value for row in range(table+1,leaf.max_row+1)],
                             [label for _, label in ranked])
            self.assertFalse(any(row[0] == "本题第几次" for row in leaf.values))

    def test_json_matches_excel_and_preserves_full_text_for_analysis(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            body = "优先选甲品牌"
            record = dict(dataType="基线诊断", questionSetType="核心问题", startedAt=None,
                          finishedAt=None, platform="豆包", question="怎么选？", answer=body,
                          searchUrls=["https://example.org/a"], citationUrls=["https://example.com/b"],
                          conversationUrl=None)
            source = folder / "source.xlsx"
            book = Workbook()
            book.active.title = "回答"
            book.active.append(geo.SOURCE_HEADERS)
            book.active.append(["基线诊断", "核心问题", None, None, "豆包", "怎么选？", body,
                                "https://example.org/a", "https://example.com/b", None])
            book.save(source)

            def fake_response(request, timeout):
                payload = json.loads(request.data)
                if request.full_url == geo.DEEPSEEK_URL:
                    model_body = json.loads(payload["messages"][1]["content"])["answer"]
                    self.assertTrue(model_body.endswith(body))
                    extraction = {"entities":[{"name":"甲品牌","aliases":[]}],
                                  "recommendations":[{"name":"甲品牌","quote":body,"rank":1}],
                                  "target_quotes":[body]}
                    response = {"choices":[{"finish_reason":"stop","message":{"content":json.dumps(extraction)}}]}
                else:
                    self.assertTrue(payload["state"]["answer"].endswith(body))
                    response = {"model":geo.DECISION_MODEL,"answers":{
                        key:{"choice":"q0" if key == "evidence" else "yes"}
                        for key in payload["questions"]}}
                return io.StringIO(json.dumps(response))

            raw_output = folder / "raw-output.xlsx"
            json_source = folder / "source.json"

            def run_json(output):
                json_source.write_text(json.dumps({"schemaVersion":5,"records":[record]}),encoding="utf-8")
                return geo.main([str(json_source),"--seegeo-json","--target-brand","甲品牌","--output",str(output)])

            config = {"DEEPSEEK_API_KEY":"mock","DASHSCOPE_API_KEY":"mock",
                      "BAILIAN_DECISION_ENDPOINT":"https://test.maas.aliyuncs.com/compatible-mode/v1/systemone"}
            with patch.dict(os.environ,config), patch.object(geo,"build_opener") as opener:
                opener.return_value.open.side_effect = fake_response
                self.assertEqual(geo.main([str(source),"--target-brand","甲品牌","--output",str(raw_output)]),0)
                json_output = folder / "json-output.xlsx"
                self.assertEqual(run_json(json_output),0)
                legacy = load_workbook(raw_output)
                integrated = load_workbook(json_output)
                self.assertEqual(legacy.sheetnames, integrated.sheetnames)
                for title in legacy.sheetnames:
                    self.assertEqual(list(legacy[title].values), list(integrated[title].values))
                self.assertEqual(integrated.worksheets[1]["L2"].value,1)
                legacy.close()
                integrated.close()

                record["answer"] = "😀" * 17000 + body
                record["searchUrls"] = ["https://example.org/" + "a" * 16001, "https://example.net/2"]
                long_output = folder / "long-output.xlsx"
                self.assertEqual(run_json(long_output),0)
                long_book = load_workbook(long_output)
                detail = long_book.worksheets[1]
                headers = [cell.value for cell in detail[1]]
                self.assertEqual(detail["G2"].value + detail.cell(2,headers.index("正文续 1")+1).value,record["answer"])
                self.assertEqual(detail["H2"].value + detail.cell(2,headers.index("搜索 URL续 1")+1).value,
                                 "\n".join(record["searchUrls"]))
                self.assertEqual(detail["L2"].value,1)
                domains = {row[1]:row[2] for row in long_book["总览"].values if row[0] == "搜索"}
                self.assertEqual(domains,{"example.org":1,"example.net":1})
                long_book.close()

                record["answer"] = "另一条" + body
                opener.return_value.open.side_effect = lambda request, timeout: (_ for _ in ()).throw(TimeoutError())
                timeout_output = folder / "timeout-output.xlsx"
                with patch.object(geo.time,"sleep"):
                    self.assertEqual(run_json(timeout_output),0)
                with timeout_output.open("rb") as handle:
                    pending = load_workbook(handle)
                    self.assertEqual(pending.worksheets[1]["L2"].value,"待复核")
                    pending.close()
                rules_book = load_workbook(timeout_output)
                rules = rules_book.worksheets[1].conditional_formatting
                self.assertEqual(rules["L2"][0].formula, ['L2="待复核"'])
                self.assertEqual(rules["L2"][0].dxf.fill.bgColor.rgb, "FFFFC7CE")
                rules_book.close()

                record["answer"] = "鉴权测试" + body
                def unauthorized(request, timeout):
                    raise HTTPError(request.full_url,401,"Unauthorized",None,io.BytesIO())
                opener.return_value.open.side_effect = unauthorized
                auth_output = folder / "auth-output.xlsx"
                self.assertEqual(run_json(auth_output),1)
                self.assertFalse(auth_output.exists())


if __name__ == "__main__":
    unittest.main()
