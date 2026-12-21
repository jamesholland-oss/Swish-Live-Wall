"""Isolated phone-sized browser smoke test; no production servers or credentials."""
import json, os, pathlib, subprocess, tempfile, time, urllib.request, socket
from playwright.sync_api import sync_playwright
root=pathlib.Path(__file__).resolve().parents[1]
sock=socket.socket();sock.bind(("127.0.0.1",0));port=sock.getsockname()[1];sock.close()
base=f"http://127.0.0.1:{port}"
with tempfile.TemporaryDirectory(prefix="swish-portal-") as d:
    env={"PATH":os.environ["PATH"],"HOME":d,"PORT":str(port),"DATA_DIR":d,"AGENT_ENROLLMENT_KEY":"test-enroll","CONTROL_USERS_JSON":json.dumps([{"email":"admin@test.invalid","password":"test-password","role":"admin"}]),"SWISH_OPS_RECOVERY_ENABLED":"1","SWISH_AI_API_KEY":"synthetic-test-key-no-provider-call"}
    p=subprocess.Popen(["node","control-server/server-wrapper.js"],cwd=root,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
    try:
        for _ in range(100):
            try:
                urllib.request.urlopen(base+"/health",timeout=1).close();break
            except Exception: time.sleep(.05)
        def post(path,body,token):
            req=urllib.request.Request(base+path,data=json.dumps(body).encode(),headers={"Content-Type":"application/json","Authorization":"Bearer "+token})
            return json.load(urllib.request.urlopen(req))
        for i,room in enumerate(["FN Breaks","WN Hits","TT Grails"]):
            a=post("/api/agent/enroll",{"roomName":room,"hostname":"Test-Mac-"+str(i),"platform":"darwin-arm64"},"test-enroll")
            post("/api/agent/heartbeat",{"agentId":a["agentId"],"roomId":a["roomId"],"appVersion":"1.0.0-dev.1","capabilities":["ops-jobs-v1"],"metrics":{"localIp":"192.168.3."+str(105+i),"cpuPercent":24+i,"memoryPressurePercent":22,"memoryUsedGb":18,"diskFreeGb":284,"uptimeSeconds":562000,"swapUsedMb":120,"thermalStatus":"normal","obsRunning":True,"obsWebSocketReachable":True,"obsWebSocketAuthenticated":True,"streamingActive":True,"recordingActive":True,"recordingDirectory":"/Volumes/Swish Drive/TT Grails/CONTENT","network":{"interface":"en0","uploadMbps":48.2,"downloadMbps":12.1},"obsStats":{"renderSkippedFrames":2,"outputSkippedFrames":0},"routing":{"enabled":False,"helperAvailable":True,"pending":0},"productionApps":{"obs":{"running":True,"version":"32.0.4"},"shade":{"running":True,"mounted":True,"version":"1.8"},"streamDeck":{"running":True,"version":"7.0"}},"agentRssMb":69,"agentCpuPercent":0.3,"agentMode":"standalone","interfaces":[{"name":"en0","ip":"192.168.3."+str(105+i),"mac":"aa:bb:cc:dd:ee:"+str(i)+str(i)}]}},a["token"])
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.environ.get("SWISH_TEST_CHROMIUM","/usr/bin/chromium"),headless=True,args=["--no-sandbox"])
            page=browser.new_page(viewport={"width":390,"height":844},device_scale_factor=1,is_mobile=True,has_touch=True)
            errors=[];page.on("pageerror",lambda err:errors.append(str(err)))
            page.goto(base+"/monitor")
            page.locator("input[name=email]").fill("admin@test.invalid")
            page.locator("input[name=password]").fill("test-password")
            page.get_by_role("button",name="Sign in",exact=True).click()
            page.locator("#rooms").get_by_text("TT Grails",exact=True).wait_for()
            if os.environ.get("SWISH_TEST_SCREENSHOTS"): page.screenshot(path="/tmp/swish-portal-overview.png",full_page=True)
            page.locator("#rooms").get_by_text("TT Grails",exact=True).click()
            page.get_by_role("heading",name="TT Grails").wait_for()
            page.get_by_text("48.2 Mbps",exact=True).wait_for()
            assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth"),"mobile horizontal overflow"
            page.evaluate("window.scrollTo(0,0)")
            if os.environ.get("SWISH_TEST_SCREENSHOTS"): page.screenshot(path="/tmp/swish-portal-room.png",full_page=True)
            page.get_by_role("button",name="Enable routing for this room").click()
            page.get_by_role("button",name="Disable routing for this room").wait_for()
            page.get_by_role("button",name="Request diagnostic archive").click()
            page.get_by_text("Diagnostic archive",exact=True).wait_for()
            # Real portal preview and room scoping, deliberately no provider call.
            wall_ai=page.locator("#detail .ai-conversation")
            wall_ai.locator("textarea").fill("Why is OBS slow?")
            wall_ai.get_by_role("button",name="Prepare AI analysis").click()
            wall_ai.get_by_text("Confirm AI request",exact=True).wait_for()
            assert "192.168" not in wall_ai.locator("pre").inner_text()
            page.locator("#admin > summary").click()
            page.get_by_role("button",name="Load operations report").click()
            page.locator(".fleet-results table").wait_for()
            assert page.locator(".fleet-results table tr").count()==4
            knowledge=page.locator("#knowledge-admin")
            knowledge.locator("input").fill("OBS troubleshooting")
            knowledge.locator("textarea").fill("Review approved OBS settings.")
            page.once("dialog",lambda d:d.accept())
            knowledge.get_by_role("button",name="Save approved knowledge").click()
            knowledge.get_by_text("OBS troubleshooting · sop",exact=True).wait_for()
            assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth"),"mobile horizontal overflow after report/AI"
            assert not errors,errors
            page.get_by_role("button",name="Sign out").click()
            assert page.get_by_role("heading",name="Studio monitoring").is_visible()
            browser.close()
            print("PASS: mobile login, room health, responsive layout, room routing toggle, queued diagnostic, AI preview, fleet report, knowledge entry, sign out.")
    finally:
        p.terminate();p.wait(timeout=5)
