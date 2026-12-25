# -*- coding: utf-8 -*-
"""
演示课题《企业数字化转型与全要素生产率（仿真演示）》
基准面板构建脚本：合并 DS01（财务与治理表）与 DS02（年报数字化词频表），
执行样本筛选、核心变量构造与 1%/99% 缩尾，输出 BASELINE/panels/panel_baseline.csv。
"""
from pathlib import Path
import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
DS01_PATH = ROOT / "公共文件" / "仿真原始数据" / "DS01_sim_firm_financial.csv"
DS02_PATH = ROOT / "公共文件" / "仿真原始数据" / "DS02_sim_digital_text.csv"
OUT_PANEL = ROOT / "BASELINE" / "panels" / "panel_baseline.csv"

WINSOR_VARS = ["TFP", "Dig", "Size", "Lev", "ROA", "Cashflow", "Age", "SA_abs"]


def main() -> None:
    ds01 = pd.read_csv(DS01_PATH, dtype={"stkcd": str})
    ds02 = pd.read_csv(DS02_PATH, dtype={"stkcd": str})

    raw_n = len(ds01)
    assert not ds01.duplicated(["stkcd", "year"]).any(), "DS01主键不唯一"
    assert not ds02.duplicated(["stkcd", "year"]).any(), "DS02主键不唯一"

    df = ds01.merge(ds02, on=["stkcd", "year"], how="left", validate="1:1")

    # 1. 剔除金融业（证监会行业代码首字母为 J）
    df = df[~df["indcd"].astype(str).str.startswith("J")].copy()
    after_fin = len(df)

    # 2. 剔除 ST/PT 公司-年度样本
    df = df[df["is_st"] != 1].copy()
    after_st = len(df)

    # 3. 剔除核心字段缺失或总资产非正观测
    core_cols = [
        "total_assets", "total_liab", "net_profit",
        "op_cashflow", "tfp_lp", "sa_abs", "dig_keyword_cnt",
    ]
    df = df.dropna(subset=core_cols).copy()
    df = df[df["total_assets"] > 0].copy()
    after_miss = len(df)

    # 4. 构造核心变量与控制变量（对齐 BASELINE_SPEC.md v1.0）
    df["TFP"] = df["tfp_lp"].astype(float)
    df["Dig"] = np.log1p(df["dig_keyword_cnt"].astype(float))
    df["Size"] = np.log(df["total_assets"].astype(float))
    df["Lev"] = df["total_liab"].astype(float) / df["total_assets"].astype(float)
    df["ROA"] = df["net_profit"].astype(float) / df["total_assets"].astype(float)
    df["Cashflow"] = df["op_cashflow"].astype(float) / df["total_assets"].astype(float)
    df["Age"] = np.log(df["year"].astype(float) - df["list_year"].astype(float) + 1.0)
    df["SA_abs"] = df["sa_abs"].astype(float)

    # 5. 剔除固定效应单例（单个企业观测数 < 2）
    firm_cnt = df.groupby("stkcd")["year"].transform("count")
    df = df[firm_cnt >= 2].copy()
    final_n = len(df)

    # 6. 全样本 1%/99% 双侧缩尾（虚拟变量 soe 不缩尾）
    for col in WINSOR_VARS:
        lo, hi = df[col].quantile([0.01, 0.99])
        df[col] = df[col].clip(lower=lo, upper=hi).round(6)

    keep_cols = ["stkcd", "year", "indcd", "soe"] + WINSOR_VARS
    OUT_PANEL.parent.mkdir(parents=True, exist_ok=True)
    df[keep_cols].to_csv(OUT_PANEL, index=False, encoding="utf-8")

    print(
        f"样本筛选瀑布: 原始={raw_n} -> 剔除金融业={after_fin} -> "
        f"剔除ST/PT={after_st} -> 剔除核心缺失={after_miss} -> 最终入模={final_n} "
        f"(企业数={df['stkcd'].nunique()})"
    )
    print(df[WINSOR_VARS + ["soe"]].describe().T[["count", "mean", "std", "min", "50%", "max"]].round(4))


if __name__ == "__main__":
    main()
