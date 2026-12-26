"""Exercise the real CLI in disposable directories. No real account, gateway or chat."""
import importlib.util
import tempfile
from pathlib import Path
from unittest.mock import patch
import tomllib
import os

repo=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location("wb_setup",repo/'setup.py')
app=importlib.util.module_from_spec(spec)
spec.loader.exec_module(app)
with tempfile.TemporaryDirectory(prefix='wb-install-') as temp:
    root=Path(temp).resolve()
    app.LOCAL=root/'本机 Application'
    app.LOCAL.mkdir()
    app.APP=app.LOCAL/'CodexWorkBuddyCN'
    app.HOME=root/'模拟 Codex'
    app.HOME.mkdir()
    app.CONFIG=app.HOME/'config.toml'
    app.CACHE=app.HOME/'plugins/cache/workbuddy-cn/wb-cn'/app.VERSION
    real=app.prerequisites()
    assert real['codex_home']==str(app.HOME)
    original=b'model = "gpt-5.1"\r\nmodel_reasoning_effort = "high"\r\n# preserve the user config\r\n[features]\r\n'
    app.CONFIG.write_bytes(original)
    with patch.object(app,'prerequisites',return_value=real),patch.object(app,'port_available'),patch.object(app,'stop_owned_gateway'):
        app.install()
        raw=app.CONFIG.read_bytes()
        data=app.load_config(raw)
        assert raw.startswith(original) and data['model']=='gpt-5.1' and data['model_reasoning_effort']=='high'
        assert 'model_provider' not in data
        assert len(data['model_providers']['workbuddy_cn']['experimental_bearer_token'])==64
        assert app.remove_block(raw,app.installed()[0])==original
        assert (app.CACHE/'skills/workbuddy-bridge/SKILL.md').exists()
        assert (app.CACHE/'skills/workbuddy-subagent/SKILL.md').exists()
        print('Native plugin marketplace, cache, independent provider and byte-for-byte unmerge passed.')
        try:
            app.install()
            raise AssertionError('Second install allowed')
        except app.Problem:
            assert app.CONFIG.read_bytes()==raw
        mod=raw.replace(b'127.0.0.1:10100',b'127.0.0.1:10101')
        try:
            app.remove_block(mod,app.installed()[0])
            raise AssertionError('Uninstall ignored a modified managed block')
        except app.Problem:
            pass
        later=b'\r\n[projects."temporary"]\r\ntrust_level = "trusted"\r\n'
        app.CONFIG.write_bytes(raw+later)
        app.uninstall()
        assert app.CONFIG.read_bytes()==original+later
        assert not app.APP.exists() and not app.CACHE.exists()
        print('Duplicate install, conflict checks, later settings and uninstall passed.')
