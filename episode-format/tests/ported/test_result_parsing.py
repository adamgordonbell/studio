


from episode_format import util


# 
def test_extract_xml_blocks() -> None:
    input_string = """
    sfsfsdfsf
    sdfsd
     <thinking>
    1
    </thinking>
     <thinking>
    2
    </thinking>
    <thinking>
    sdfss
    </thinking>
    <top>
    dfdff
    </top>
    """

    expected_output = {'thinking': 'sdfss', 'top': 'dfdff'}

    result = util.extract_xml_blocks(input_string)
    print(result)
    assert result == expected_output

def test_extract_xml_blocks2() -> None:
    input_string = """
    sfsfsdfsf
    <top>
    **Guest:**<!--(01:33)--><b></b>
    </top>
    """
    expected_output = {'top': '**Guest:**<!--(01:33)--><b></b>'}

    result = util.extract_xml_blocks(input_string)
    assert result == expected_output
