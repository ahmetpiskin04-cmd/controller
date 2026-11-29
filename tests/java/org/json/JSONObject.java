package org.json;
import java.util.*;
public class JSONObject {
    final LinkedHashMap<String,Object> m = new LinkedHashMap<>();
    public JSONObject put(String k, Object v) { m.put(k, v); return this; }
    public JSONObject put(String k, int v) { m.put(k, v); return this; }
    public String toString() { StringBuilder sb = new StringBuilder("{"); boolean f = true; for (Map.Entry<String,Object> e : m.entrySet()) { if (!f) sb.append(","); f = false; Object v = e.getValue(); sb.append("\"").append(e.getKey()).append("\":").append(v instanceof String ? "\"" + v + "\"" : v); } return sb.append("}").toString(); }
}
