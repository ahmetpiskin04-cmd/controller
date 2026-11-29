package org.json;
import java.util.*;
public class JSONArray {
    final List<Object> l = new ArrayList<>();
    public JSONArray put(Object o) { l.add(o); return this; }
    public String toString() { StringBuilder sb = new StringBuilder("["); for (int i = 0; i < l.size(); i++) { if (i > 0) sb.append(","); sb.append(l.get(i)); } return sb.append("]").toString(); }
}
