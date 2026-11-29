package com.evim.app;

import java.io.BufferedReader;
import java.io.InputStreamReader;

/** Test düzeneği: stdin'den satır satır okur. "S|sorgu|isim" -> eşleşme skoru; diğer satırlar -> LocalCommands.parse sonucu ("telefon-json" ya da "-"). */
public class Main {
    public static void main(String[] a) throws Exception {
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, "UTF-8"));
        java.io.PrintStream out = new java.io.PrintStream(System.out, true, "UTF-8");
        for (String line; (line = in.readLine()) != null; ) {
            if (line.startsWith("S|")) {
                String[] p = line.split("[|]", 3);
                out.println(LocalCommands.matchScore(p[1], p[2]));
                continue;
            }
            if (line.startsWith("L|")) {
                String[] p = line.split("[|]", 3);
                out.println(LocalCommands.matchLoose(p[1], p[2]));
                continue;
            }
            LocalCommands.Result r = LocalCommands.parse(line);
            out.println(r == null ? "-" : r.phone);
        }
    }
}
