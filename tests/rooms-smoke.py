"""Run from the repository root with Python Playwright and Edge installed."""
import os
import subprocess
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

with tempfile.TemporaryDirectory() as directory:
    env = {**os.environ, "PORT": "18040", "VOICEMATH_DATA": directory}
    server = subprocess.Popen(["node", "server.js"], env=env, stdout=subprocess.PIPE,
                              text=True, cwd=Path(__file__).resolve().parents[1])
    try:
        assert "18040" in server.stdout.readline()
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(channel="msedge", args=[
                "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
            ])
            try:
                host = browser.new_page()
                guest = browser.new_page()
                for page, name in [(host, "host"), (guest, "guest")]:
                    page.set_viewport_size({"width":1440,"height":950})
                    page.goto("http://127.0.0.1:18040")
                    expect(page.locator("#empty-screen")).to_be_visible()
                    expect(page.locator("#record")).to_be_disabled()
                    if name=="host":
                        expect(page.locator("#coop")).to_be_visible()
                        page.click("#library")
                        expect(page.locator("#library-drawer")).to_be_visible()
                        expect(page.locator("#library-items")).to_contain_text("No local packs")
                        page.click("#library-close")
                        page.screenshot(path="desktop.png")
                        page.set_viewport_size({"width":390,"height":844})
                        page.screenshot(path="mobile.png")
                        page.set_viewport_size({"width":1440,"height":950})
                        page.click("#rooms")
                        expect(page.locator("#room-auth")).to_be_visible()
                        page.screenshot(path="multiplayer.png")
                        page.click("#online-close")
                    page.click("#demo")
                    page.click("#account")
                    expect(page).to_have_url("http://127.0.0.1:18040/user/")
                    if name=="host":
                        page.screenshot(path="account.png")
                    page.click("#credentials")
                    page.fill("[name=name]", name)
                    page.fill("[name=password]", "test-only password 234")
                    page.click("#account-form [value=register]")
                    expect(page.locator("#profile-name")).to_have_text(name)
                    page.click("#account-back")
                    page.click("#rooms")
                host.check("[name=share]")
                host.click("#join-form [value=create]")
                expect(host.locator("#lobby p").first).to_contain_text("Room ")
                code = host.locator("#lobby p").first.inner_text().split()[-1]
                guest.click("#join-tab")
                guest.fill("[name=code]", code)
                guest.check("[name=share]")
                guest.click("#join-form [value=join]")
                expect(guest.locator("#lobby p").first).to_have_text("Room "+code)
                for page, role in [(host, "Milo"), (guest, "Pip")]:
                    page.get_by_label(role, exact=True).check()
                    page.get_by_role("button", name="Ready", exact=True).click()
                    expect(page.get_by_role("button", name="Cancel ready")).to_be_visible()
                expect(host.locator("#lobby li").last).to_contain_text("Ready")
                host.get_by_role("button", name="Start recording", exact=True).click()
                for page in [host, guest]:
                    expect(page.get_by_role("button", name="Back to studio")).to_be_visible()
                    page.get_by_role("button", name="Back to studio").click()
                expect(guest.locator("#record")).to_be_disabled()
                host.click("#record")
                expect(guest.locator("#count")).to_have_text("1 / 6 TAKES", timeout=15000)
                expect(guest.locator("#take")).to_be_enabled()
                host.click("#rooms")
                host.get_by_role("button", name="Close room").click()
                expect(guest.locator("#rooms")).to_have_text("Multiplayer")
                expect(guest.locator("#count")).to_have_text("0 / 6 TAKES")
                guest.click("#account")
                guest.click("#logout")
                expect(guest.locator("#account-form")).to_be_visible()
                guest.fill("[name=name]", "guest")
                guest.fill("[name=password]", "test-only password 234")
                guest.click("#account-form [value=login]")
                expect(guest.locator("#profile-name")).to_have_text("guest")
                print("Two-browser room and account smoke test passed.")
            finally:
                browser.close()
    finally:
        server.terminate()
        server.wait(timeout=5)
