import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import { resolveSurfaceInfo } from "./surface";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("root element missing");

// 렌더 전에 이 문서가 어느 화면(사이드 패널·탭·팝업 창)인지 정한다(#349 — 연결의 첫 메시지와 현재 탭 조회가 이 값을 쓴다).
void resolveSurfaceInfo().finally(() => {
  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
});
