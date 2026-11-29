// Yalnızca bu bilgisayardan erişilen küçük HTTP ucu (127.0.0.1:3101). Ajan, telefondan gelen monitör komutlarını buraya iletir.
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace Kumanda
{
    class Api
    {
        public const int Port = 3101;
        readonly Engine engine;
        HttpListener listener;

        public Api(Engine engine) { this.engine = engine; }

        public bool Start()
        {
            try
            {
                listener = new HttpListener();
                listener.Prefixes.Add("http://127.0.0.1:" + Port + "/");
                listener.Start();
            }
            catch (Exception) { return false; }
            Thread t = new Thread(Loop);
            t.IsBackground = true;
            t.Start();
            return true;
        }

        public void Stop() { try { if (listener != null) listener.Close(); } catch (Exception) { } }

        void Loop()
        {
            while (listener.IsListening)
            {
                HttpListenerContext ctx;
                try { ctx = listener.GetContext(); } catch (Exception) { break; }
                ThreadPool.QueueUserWorkItem(delegate { Handle(ctx); });
            }
        }

        static void Reply(HttpListenerContext ctx, int code, object obj)
        {
            byte[] b = Encoding.UTF8.GetBytes(obj == null ? "" : new JavaScriptSerializer().Serialize(obj));
            ctx.Response.StatusCode = code;
            ctx.Response.ContentType = "application/json; charset=utf-8";
            ctx.Response.Headers["Cache-Control"] = "no-store";
            ctx.Response.ContentLength64 = b.Length;
            ctx.Response.OutputStream.Write(b, 0, b.Length);
        }

        // Windows ana ses seviyesi: GET -> { level, muted }, POST { value: 0-100 } ya da { mute: true|false }.
        static void HandleVolume(HttpListenerContext ctx)
        {
            HttpListenerRequest req = ctx.Request;
            Dictionary<string, object> res = new Dictionary<string, object>();
            if (req.HttpMethod == "GET")
            {
                int level; bool muted;
                if (Audio.Get(out level, out muted)) { res["level"] = level; res["muted"] = muted; }
                else res["unavailable"] = true;
                Reply(ctx, 200, res);
                return;
            }
            if (req.HttpMethod == "POST")
            {
                string text;
                using (StreamReader sr = new StreamReader(req.InputStream, Encoding.UTF8)) text = sr.ReadToEnd();
                if (text.Length > 200) { Reply(ctx, 400, null); return; }
                Dictionary<string, object> b = new JavaScriptSerializer().DeserializeObject(text) as Dictionary<string, object>;
                if (b == null) { Reply(ctx, 400, null); return; }
                if (b.ContainsKey("value")) res["ok"] = Audio.SetLevel(Convert.ToInt32(b["value"]));
                else if (b.ContainsKey("mute") && b["mute"] is bool) res["ok"] = Audio.SetMute((bool)b["mute"]);
                else { Reply(ctx, 400, null); return; }
                Reply(ctx, 200, res);
                return;
            }
            Reply(ctx, 404, null);
        }

        void Handle(HttpListenerContext ctx)
        {
            try
            {
                HttpListenerRequest req = ctx.Request;
                string host = req.Headers["Host"];
                // Yalnızca yerel istek, doğru Host ve özel başlık: başka sitelerin (DNS yeniden bağlama, form) erişimini engeller.
                if (!IPAddress.IsLoopback(req.RemoteEndPoint.Address) || (host != "127.0.0.1:" + Port && host != "localhost:" + Port)
                    || req.Headers["X-Requested-With"] != "evim") { Reply(ctx, 403, null); return; }
                if (req.Url.AbsolutePath == "/volume") { HandleVolume(ctx); return; }
                if (req.Url.AbsolutePath != "/monitors") { Reply(ctx, 404, null); return; }

                if (req.HttpMethod == "GET")
                {
                    List<object> arr = new List<object>();
                    foreach (MonitorInfo m in engine.List())
                    {
                        Dictionary<string, object> d = new Dictionary<string, object>();
                        d["index"] = m.Index; d["name"] = m.Name; d["brightness"] = m.Brightness; d["off"] = m.Off;
                        if (m.Pending) d["pending"] = true;
                        if (m.Soft) d["soft"] = true;
                        if (m.Blue >= 0) d["blue"] = m.Blue;
                        arr.Add(d);
                    }
                    Dictionary<string, object> root = new Dictionary<string, object>();
                    root["monitors"] = arr;
                    Reply(ctx, 200, root);
                    return;
                }
                if (req.HttpMethod == "POST")
                {
                    string text;
                    using (StreamReader sr = new StreamReader(req.InputStream, Encoding.UTF8)) text = sr.ReadToEnd();
                    if (text.Length > 1000) { Reply(ctx, 400, null); return; }
                    Dictionary<string, object> b = new JavaScriptSerializer().DeserializeObject(text) as Dictionary<string, object>;
                    string kind = b != null && b.ContainsKey("kind") ? b["kind"] as string : null;
                    if (b == null || !b.ContainsKey("index") || !b.ContainsKey("value") || (kind != null && kind != "blue" && kind != "power"))
                    { Reply(ctx, 400, null); return; }
                    Dictionary<string, object> res = new Dictionary<string, object>();
                    res["ok"] = engine.Set(Convert.ToInt32(b["index"]), Convert.ToInt32(b["value"]), kind);
                    Reply(ctx, 200, res);
                    return;
                }
                Reply(ctx, 404, null);
            }
            catch (Exception)
            {
                try { Reply(ctx, 500, null); } catch (Exception) { }
            }
            finally
            {
                try { ctx.Response.Close(); } catch (Exception) { }
            }
        }
    }
}
