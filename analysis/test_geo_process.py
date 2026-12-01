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

                record["answer"] = "鉴权测试" + body
                def unauthorized(request, timeout):
                    raise HTTPError(request.full_url,401,"Unauthorized",None,io.BytesIO())
                opener.return_value.open.side_effect = unauthorized
                auth_output = folder / "auth-output.xlsx"
                self.assertEqual(run_json(auth_output),1)
                self.assertFalse(auth_output.exists())


if __name__ == "__main__":
    unittest.main()
